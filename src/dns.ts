// Authoritative DNS for the sandcats zone (e.g. sandcats.io), over UDP and TCP.
//
// The zone is tiny and almost entirely derived from the database:
//
//   B                         SOA, NS, A (apexIp), plus static records (MX etc.)
//   <static name>.B           the static records configured for that name (SendGrid CNAMEs)
//   H.B and anything below it A <host ip>          (wildcard to any depth)
//   _acme-challenge.H.B       A <host ip>, and TXT values from the acme_txt table
//
// where H is a registered host that has an IP and is not blocked. Everything else in the zone
// is NXDOMAIN; names outside the zone are REFUSED.
//
// answerDnsQuery() is a pure function from query bytes to response bytes, and reads the store
// on every call. Nothing is cached in memory, so an edit made to the database by another
// process (the admin tool, the sqlite3 shell) is visible on the very next query.
//
// Why the NODATA / NXDOMAIN distinction matters: Let's Encrypt looks up CAA records for every
// name it validates, walking up the tree. A name that exists but has no CAA record must answer
// NOERROR with an empty answer section and the SOA in the authority section ("NODATA"), which
// means "no CAA here, keep going". Answering NXDOMAIN for a name that has an A record would be
// self-contradictory, and SERVFAIL or a timeout makes Let's Encrypt refuse to issue at all.
// Resolvers also cache negative answers using the SOA's minimum/TTL, which is why the SOA must
// be present in the authority section of both kinds of negative answer (RFC 2308).
//
// Wire format: dns-packet is used to encode resource record data (SOA, TXT, MX, ...), and the
// tests use it to decode responses. Parsing the query, and laying out the response around those
// records, is done here at the byte level, for two reasons:
//
//   - The response must echo the query name with its exact original bytes. Let's Encrypt
//     randomises the letter case of the names it queries ("0x20 encoding") and rejects
//     answers that do not match. dns-packet decodes names to dotted strings, which cannot
//     represent a label containing a "." or bytes that are not valid UTF-8. Instead we copy the
//     question section verbatim from the query, and give every answer record the owner name
//     0xC00C, a compression pointer to the question name at offset 12. That is also what most
//     authoritative servers do, and it keeps responses small.
//   - dns-packet's decoder throws on many malformed inputs and would need wrapping anyway, and
//     we only need a handful of header fields, the question, and the OPT record.

import dgram from "node:dgram";
import net from "node:net";

import dnsPacket from "dns-packet";
import type { Answer } from "dns-packet";

import type { Config, StaticRecord } from "./config.ts";
import type { Logger } from "./log.ts";
import type { Store } from "./store.ts";

// --- Protocol constants ---------------------------------------------------------------------

// Record types, as numbers on the wire.
const TYPE_A = 1;
const TYPE_NS = 2;
const TYPE_CNAME = 5;
const TYPE_SOA = 6;
const TYPE_HINFO = 13;
const TYPE_MX = 15;
const TYPE_TXT = 16;
const TYPE_OPT = 41;
const TYPE_IXFR = 251;
const TYPE_AXFR = 252;
const TYPE_ANY = 255;

/** Wire type numbers of the record types we ever serve, keyed by dns-packet's type names. */
const TYPE_NUMBERS: Record<string, number> = {
  A: TYPE_A,
  NS: TYPE_NS,
  CNAME: TYPE_CNAME,
  SOA: TYPE_SOA,
  HINFO: TYPE_HINFO,
  MX: TYPE_MX,
  TXT: TYPE_TXT,
};

const CLASS_IN = 1;
const CLASS_ANY = 255;

const OPCODE_QUERY = 0;

const RCODE_NOERROR = 0;
const RCODE_FORMERR = 1;
const RCODE_NXDOMAIN = 3;
const RCODE_NOTIMP = 4;
const RCODE_REFUSED = 5;
/** BADVERS is extended rcode 16: the low 4 bits (0) go in the header, the rest in the OPT. */
const EXTENDED_RCODE_BADVERS = 16;

// Header flag bits (in the 16-bit word at offset 2).
const FLAG_QR = 0x8000;
const FLAG_AA = 0x0400;
const FLAG_TC = 0x0200;
const FLAG_RD = 0x0100;

const HEADER_LENGTH = 12;
/** Offset of the question name in any message: right after the header. */
const QNAME_OFFSET = HEADER_LENGTH;

/** UDP response limit for clients that do not use EDNS (RFC 1035). */
const UDP_LIMIT_WITHOUT_EDNS = 512;
/**
 * The UDP payload size we advertise and the most we will send over UDP. 1232 is the value
 * agreed at DNS Flag Day 2020: it avoids IP fragmentation on practically every path.
 */
const EDNS_UDP_PAYLOAD_SIZE = 1232;
/** A TCP message is framed by a 16-bit length, so this is a hard limit. */
const TCP_MESSAGE_LIMIT = 65535;

// SOA timers. Nothing uses refresh/retry/expire since there are no secondaries; they are kept
// at the values the old PowerDNS deployment served. The minimum field is no longer used by
// resolvers for negative caching on its own: they use min(SOA TTL, minimum) (RFC 2308).
const SOA_REFRESH = 60;
const SOA_RETRY = 60;
const SOA_EXPIRE = 604800;
const SOA_MINIMUM = 3600;

const ACME_CHALLENGE_LABEL = "_acme-challenge";

// --- Query parsing --------------------------------------------------------------------------

interface ParsedQuestion {
  /** The labels of the question name, ASCII-lowercased, most specific first. */
  labels: string[];
  /** For each label, the offset of its length byte in the message. */
  labelOffsets: number[];
  qtype: number;
  qclass: number;
  /** Offset just past the question section. */
  end: number;
}

interface EdnsInfo {
  /** The client's advertised UDP payload size. */
  udpPayloadSize: number;
  version: number;
}

/**
 * Lowercase ASCII letters only. DNS case-insensitivity is defined for ASCII alone (RFC 4343),
 * so bytes >= 0x80 are left as they are. Latin-1 decoding maps each byte to one character, so
 * any label, however odd, becomes a string that can be compared exactly.
 */
function labelToLowerString(buf: Buffer, start: number, end: number): string {
  const bytes = Buffer.from(buf.subarray(start, end));
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b >= 0x41 && b <= 0x5a) bytes[i] = b + 0x20;
  }
  return bytes.toString("latin1");
}

/**
 * Parse the single question at offset 12. Returns null if it is malformed. Compression pointers
 * are rejected: the question name is the first name in the message, so there is nothing earlier
 * for a pointer to refer to.
 */
function parseQuestion(buf: Buffer): ParsedQuestion | null {
  const labels: string[] = [];
  const labelOffsets: number[] = [];
  let offset = QNAME_OFFSET;
  let nameLength = 1; // the terminating zero byte
  for (;;) {
    if (offset >= buf.length) return null;
    const length = buf[offset]!;
    if (length === 0) {
      offset += 1;
      break;
    }
    if (length > 63) return null; // pointer or reserved label type
    nameLength += length + 1;
    if (nameLength > 255) return null;
    if (offset + 1 + length > buf.length) return null;
    labelOffsets.push(offset);
    labels.push(labelToLowerString(buf, offset + 1, offset + 1 + length));
    offset += 1 + length;
  }
  if (offset + 4 > buf.length) return null;
  return {
    labels,
    labelOffsets,
    qtype: buf.readUInt16BE(offset),
    qclass: buf.readUInt16BE(offset + 2),
    end: offset + 4,
  };
}

/** Return the offset just past the name at `offset`, or null if it is malformed. */
function skipName(buf: Buffer, offset: number): number | null {
  for (;;) {
    if (offset >= buf.length) return null;
    const length = buf[offset]!;
    if (length === 0) return offset + 1;
    if ((length & 0xc0) === 0xc0) {
      // A compression pointer always ends the name.
      return offset + 2 <= buf.length ? offset + 2 : null;
    }
    if (length > 63) return null;
    offset += 1 + length;
  }
}

/**
 * Walk the answer, authority and additional sections looking for an OPT record (EDNS, RFC 6891).
 * A query normally carries nothing but possibly one OPT, but other records (e.g. a TSIG we do
 * not support) are skipped rather than rejected. Returns "malformed" if the records do not
 * parse, or if there is more than one OPT, which RFC 6891 says is a format error.
 */
function findEdns(buf: Buffer, offset: number, recordCount: number): EdnsInfo | null | "malformed" {
  let edns: EdnsInfo | null = null;
  for (let i = 0; i < recordCount; i++) {
    const nameEnd = skipName(buf, offset);
    if (nameEnd === null || nameEnd + 10 > buf.length) return "malformed";
    const type = buf.readUInt16BE(nameEnd);
    const rdlength = buf.readUInt16BE(nameEnd + 8);
    const end = nameEnd + 10 + rdlength;
    if (end > buf.length) return "malformed";
    if (type === TYPE_OPT) {
      // The OPT owner name must be the root, and there may be only one.
      if (edns !== null || nameEnd !== offset + 1) return "malformed";
      // OPT reuses the class field for the payload size and the TTL field for
      // extended-rcode (8 bits), version (8 bits) and flags (16 bits, including DO).
      edns = {
        udpPayloadSize: buf.readUInt16BE(nameEnd + 2),
        version: buf[nameEnd + 5]!,
      };
    }
    offset = end;
  }
  return edns;
}

// --- Zone lookup ----------------------------------------------------------------------------

/** A record to serve. The owner name is filled in when the response is laid out. */
type Rr = Answer;

interface LookupResult {
  rcode: number;
  answers: Rr[];
  /** True to put the zone's SOA in the authority section (negative answers). */
  soaInAuthority: boolean;
}

function soaRecord(config: Config): Rr {
  return {
    type: "SOA",
    name: ".",
    ttl: config.ttl,
    data: {
      mname: config.nameservers[0]!,
      rname: config.soaMailbox,
      // The serial is the current time. There are no secondaries, so nothing depends on it,
      // and deriving it from the clock means database edits need no bookkeeping. (It fits in
      // 32 bits until 2106.)
      serial: Math.floor(Date.now() / 1000) >>> 0,
      refresh: SOA_REFRESH,
      retry: SOA_RETRY,
      expire: SOA_EXPIRE,
      minimum: SOA_MINIMUM,
    },
  };
}

/**
 * A TXT record holding one value. A single character-string in DNS is limited to 255 bytes, so
 * a longer value is split into several strings within the one record, which is the standard
 * representation (clients concatenate them). Values written by the API are at most 255
 * characters, but the database can be edited by hand.
 */
function txtRecord(config: Config, value: string): Rr {
  const bytes = Buffer.from(value, "utf8");
  const strings: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += 255) strings.push(bytes.subarray(i, i + 255));
  if (strings.length === 0) strings.push(Buffer.alloc(0));
  return { type: "TXT", name: ".", ttl: config.ttl, data: strings };
}

function staticRecordToRr(config: Config, record: StaticRecord): Rr {
  switch (record.type) {
    case "A":
      return { type: "A", name: ".", ttl: config.ttl, data: record.value };
    case "CNAME":
      return { type: "CNAME", name: ".", ttl: config.ttl, data: record.value };
    case "MX":
      return {
        type: "MX",
        name: ".",
        ttl: config.ttl,
        data: { preference: record.priority ?? 10, exchange: record.value },
      };
    case "TXT":
      return txtRecord(config, record.value);
  }
}

function nameToLabels(name: string): string[] {
  const trimmed = name.toLowerCase().replace(/\.$/, "");
  return trimmed === "" ? [] : trimmed.split(".");
}

/** True if `labels` ends with all of `suffix` (both most-specific-first, lowercase). */
function endsWithLabels(labels: string[], suffix: string[]): boolean {
  if (suffix.length > labels.length) return false;
  const skip = labels.length - suffix.length;
  for (let i = 0; i < suffix.length; i++) {
    if (labels[skip + i] !== suffix[i]) return false;
  }
  return true;
}

function labelsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && endsWithLabels(a, b);
}

/**
 * All records that exist at the in-zone name `labels`, or null if the name does not exist.
 * `relative` is the part of the name below the zone apex.
 */
function recordsAtName(
  store: Store,
  config: Config,
  labels: string[],
  relative: string[],
): Rr[] | null {
  // The zone apex.
  if (relative.length === 0) {
    const records: Rr[] = [soaRecord(config)];
    for (const nameserver of config.nameservers) {
      records.push({ type: "NS", name: ".", ttl: config.ttl, data: nameserver });
    }
    records.push({ type: "A", name: ".", ttl: config.ttl, data: config.apexIp });
    for (const record of config.staticRecords) {
      if (labelsEqual(nameToLabels(record.name), labels)) {
        records.push(staticRecordToRr(config, record));
      }
    }
    return records;
  }

  // Static records configured at exactly this name.
  const staticHere: Rr[] = [];
  let isAncestorOfStatic = false;
  for (const record of config.staticRecords) {
    const recordLabels = nameToLabels(record.name);
    if (!endsWithLabels(recordLabels, labels)) continue;
    if (recordLabels.length === labels.length) {
      staticHere.push(staticRecordToRr(config, record));
    } else {
      isAncestorOfStatic = true;
    }
  }
  if (staticHere.length > 0) return staticHere;

  // An "empty non-terminal", e.g. _domainkey.B when s1._domainkey.B exists. The name exists
  // (it has descendants) but has no records of its own, so queries for it are NODATA. An
  // NXDOMAIN here would tell a resolver doing "QNAME minimisation" (RFC 9156) that nothing
  // exists below it either, breaking lookups of the static record itself.
  if (isAncestorOfStatic) return [];

  // A registered host: the label directly below the apex. Names deeper than that belong to
  // the same host (the wildcard).
  const hostname = relative[relative.length - 1]!;
  const host = store.getHost(hostname);
  // A host with no IP (dropped for inactivity, or cleared by an admin) or a blocked host is
  // served exactly as if it were not registered, including its _acme-challenge name.
  if (!host || host.ip === null || host.blocked) return null;

  const records: Rr[] = [{ type: "A", name: ".", ttl: config.ttl, data: host.ip }];
  if (relative.length === 2 && relative[0] === ACME_CHALLENGE_LABEL) {
    // Several values at once is normal: a certificate for H.B and *.H.B needs two.
    for (const value of store.getTxt(hostname)) records.push(txtRecord(config, value));
  }
  return records;
}

/** Answer a question about a name already known to be inside the zone. */
function lookup(
  store: Store,
  config: Config,
  labels: string[],
  relative: string[],
  qtype: number,
): LookupResult {
  const records = recordsAtName(store, config, labels, relative);
  if (records === null) {
    return { rcode: RCODE_NXDOMAIN, answers: [], soaInAuthority: true };
  }

  // A CNAME is the only record at its name, and is returned whatever type was asked for; the
  // resolver then follows it. (Our CNAMEs point outside the zone, so we do not chase them.)
  const cname = records.find((record) => record.type === "CNAME");
  if (cname) {
    return { rcode: RCODE_NOERROR, answers: [cname], soaInAuthority: false };
  }

  // ANY: answered minimally, as RFC 8482 allows, with a single synthesized HINFO record
  // "RFC8482" "" for any name that exists. ANY is mostly used for amplification attacks, and
  // no legitimate client of this zone depends on it.
  if (qtype === TYPE_ANY) {
    if (records.length === 0) return { rcode: RCODE_NOERROR, answers: [], soaInAuthority: true };
    return {
      rcode: RCODE_NOERROR,
      answers: [{ type: "HINFO", name: ".", ttl: config.ttl, data: { cpu: "RFC8482", os: "" } }],
      soaInAuthority: false,
    };
  }

  const answers = records.filter((record) => TYPE_NUMBERS[record.type] === qtype);
  // An empty answer for a name that exists is NODATA: NOERROR plus the SOA in the authority
  // section. This is the case for AAAA and CAA queries on every host name.
  return { rcode: RCODE_NOERROR, answers, soaInAuthority: answers.length === 0 };
}

// --- Response layout ------------------------------------------------------------------------

/**
 * Encode a record without its owner name: type, class, TTL, rdlength and rdata. dns-packet's
 * public API encodes whole messages only, so we encode a message holding just this record with
 * the root name (a single zero byte) and slice off the 12-byte header and that byte.
 */
function encodeRecordAfterOwner(record: Rr): Buffer {
  const message = dnsPacket.encode({ answers: [{ ...record, name: "." }] });
  return message.subarray(HEADER_LENGTH + 1);
}

/** A compression pointer to the name at `offset` (RFC 1035 section 4.1.4). */
function pointerTo(offset: number): Buffer {
  const pointer = Buffer.alloc(2);
  pointer.writeUInt16BE(0xc000 | offset);
  return pointer;
}

function optRecord(extendedRcode: number): Buffer {
  const opt: Rr = {
    type: "OPT",
    name: ".",
    udpPayloadSize: EDNS_UDP_PAYLOAD_SIZE,
    // Upper 8 bits of the 12-bit extended rcode.
    extendedRcode: extendedRcode >> 4,
    // We implement EDNS version 0 only.
    ednsVersion: 0,
    // No DNSSEC, so the DO bit is never set in replies, whatever the query said.
    flags: 0,
    flag_do: false,
    // No options (NSID, cookies, ...) are supported; unknown options in queries are ignored.
    options: [],
  };
  return Buffer.concat([Buffer.from([0]), encodeRecordAfterOwner(opt)]);
}

interface ResponseParts {
  id: number;
  /** Flags other than QR, opcode and rcode. */
  flags: number;
  opcode: number;
  /** Full rcode, up to 12 bits; the upper bits go in the OPT record. */
  rcode: number;
  /** The question section copied from the query, or empty. */
  question: Buffer;
  answers: Buffer[];
  authorities: Buffer[];
  /** Include an OPT record (only when the query had one). */
  edns: boolean;
}

function layoutResponse(parts: ResponseParts): Buffer {
  const header = Buffer.alloc(HEADER_LENGTH);
  header.writeUInt16BE(parts.id, 0);
  header.writeUInt16BE(FLAG_QR | (parts.opcode << 11) | parts.flags | (parts.rcode & 0xf), 2);
  header.writeUInt16BE(parts.question.length > 0 ? 1 : 0, 4);
  header.writeUInt16BE(parts.answers.length, 6);
  header.writeUInt16BE(parts.authorities.length, 8);
  header.writeUInt16BE(parts.edns ? 1 : 0, 10);
  return Buffer.concat([
    header,
    parts.question,
    ...parts.answers,
    ...parts.authorities,
    ...(parts.edns ? [optRecord(parts.rcode)] : []),
  ]);
}

/** A response carrying only a header: used when the question cannot be echoed. */
function headerOnlyResponse(id: number, opcode: number, rd: number, rcode: number): Buffer {
  return layoutResponse({
    id,
    flags: rd,
    opcode,
    rcode,
    question: Buffer.alloc(0),
    answers: [],
    authorities: [],
    edns: false,
  });
}

// --- Entry point ----------------------------------------------------------------------------

/**
 * Given a raw query packet, return the raw response, or null to send nothing.
 *
 * Never throws because of the packet's contents. It can throw if the store does (e.g. the
 * database is unreadable); the transport wrappers catch and log that.
 */
export function answerDnsQuery(
  store: Store,
  config: Config,
  query: Buffer,
  transport: "udp" | "tcp",
): Buffer | null {
  // Too short to have a header: we cannot even form a reply with the right ID.
  if (query.length < HEADER_LENGTH) return null;

  const id = query.readUInt16BE(0);
  const queryFlags = query.readUInt16BE(2);
  // Never answer a response: that is how reflection loops between servers start.
  if (queryFlags & FLAG_QR) return null;
  const opcode = (queryFlags >> 11) & 0xf;
  // RD is copied into the response (RFC 1035); we never offer recursion, so RA stays 0.
  const rd = queryFlags & FLAG_RD;

  // NOTIFY, UPDATE, IQUERY etc. We do not know the format of their bodies, so reply with a
  // bare header.
  if (opcode !== OPCODE_QUERY) return headerOnlyResponse(id, opcode, rd, RCODE_NOTIMP);

  const qdcount = query.readUInt16BE(4);
  if (qdcount !== 1) return headerOnlyResponse(id, opcode, rd, RCODE_FORMERR);

  const question = parseQuestion(query);
  if (question === null) return headerOnlyResponse(id, opcode, rd, RCODE_FORMERR);

  const otherRecords = query.readUInt16BE(6) + query.readUInt16BE(8) + query.readUInt16BE(10);
  const edns = findEdns(query, question.end, otherRecords);
  if (edns === "malformed") return headerOnlyResponse(id, opcode, rd, RCODE_FORMERR);

  const questionBytes = query.subarray(QNAME_OFFSET, question.end);
  const respond = (rcode: number, aa: boolean, answers: Buffer[], authorities: Buffer[]) => {
    const parts: ResponseParts = {
      id,
      flags: rd | (aa ? FLAG_AA : 0),
      opcode,
      rcode,
      question: questionBytes,
      answers,
      authorities,
      edns: edns !== null,
    };
    const full = layoutResponse(parts);

    // How much we may send. Over UDP: 512 bytes for a client without EDNS, otherwise what it
    // advertised, capped at what we advertise. RFC 6891 says to treat advertised values
    // below 512 as 512.
    let limit: number;
    if (transport === "tcp") {
      limit = TCP_MESSAGE_LIMIT;
    } else if (edns === null) {
      limit = UDP_LIMIT_WITHOUT_EDNS;
    } else {
      limit = Math.max(
        UDP_LIMIT_WITHOUT_EDNS,
        Math.min(edns.udpPayloadSize, EDNS_UDP_PAYLOAD_SIZE),
      );
    }
    if (full.length <= limit) return full;

    // Too big. Send the header and question with TC=1 and no records (except the OPT), which
    // tells the client to retry over TCP. Partial answers would risk being cached as complete.
    // This always fits: header + question + OPT is at most 12 + 259 + 11 bytes.
    return layoutResponse({
      ...parts,
      flags: parts.flags | FLAG_TC,
      answers: [],
      authorities: [],
    });
  };

  // An EDNS version we do not implement: BADVERS, advertising the version we do support.
  if (edns !== null && edns.version > 0) {
    return respond(EXTENDED_RCODE_BADVERS, false, [], []);
  }

  // CHAOS (version.bind etc.), HESIOD and the rest are not served here.
  if (question.qclass !== CLASS_IN && question.qclass !== CLASS_ANY) {
    return respond(RCODE_REFUSED, false, [], []);
  }

  // Zone transfers are not offered to anyone.
  if (question.qtype === TYPE_AXFR || question.qtype === TYPE_IXFR) {
    return respond(RCODE_REFUSED, false, [], []);
  }

  // Out of zone: we are not a resolver, so refuse rather than return an empty answer (which
  // the old server did, and which some resolvers would cache as authoritative "no data").
  const zoneLabels = nameToLabels(config.baseDomain);
  if (!endsWithLabels(question.labels, zoneLabels)) {
    return respond(RCODE_REFUSED, false, [], []);
  }
  const relative = question.labels.slice(0, question.labels.length - zoneLabels.length);

  const result = lookup(store, config, question.labels, relative, question.qtype);

  // Every answer record is owned by the question name: point at it, so that its original
  // bytes (and letter case) are echoed exactly.
  const answers = result.answers.map((record) =>
    Buffer.concat([pointerTo(QNAME_OFFSET), encodeRecordAfterOwner(record)]),
  );
  // The SOA is owned by the zone apex, which is a suffix of the question name; point at
  // where that suffix starts within the question. (For an apex query that is offset 12.)
  const apexOffset =
    relative.length < question.labelOffsets.length
      ? question.labelOffsets[relative.length]!
      : QNAME_OFFSET; // unreachable unless baseDomain is the root
  const authorities = result.soaInAuthority
    ? [Buffer.concat([pointerTo(apexOffset), encodeRecordAfterOwner(soaRecord(config))])]
    : [];

  return respond(result.rcode, true, answers, authorities);
}

// --- Network listeners ----------------------------------------------------------------------

export interface DnsServer {
  udpPort: number;
  tcpPort: number;
  close(): Promise<void>;
}

/** A TCP connection with no traffic for this long is closed (RFC 7766 suggests seconds). */
const TCP_IDLE_TIMEOUT_MS = 10_000;
/** More simultaneous TCP connections than this are refused, bounding total memory. */
const TCP_MAX_CONNECTIONS = 1000;
/**
 * If this many response bytes are waiting to be written to a TCP client (it is sending queries
 * but not reading the answers), stop reading from it until the backlog drains. The idle timeout
 * then closes it if it never does.
 */
const TCP_MAX_WRITE_BACKLOG = 64 * 1024;

/** Run answerDnsQuery, logging and swallowing errors (from the store) so one query cannot kill
 * the process. The client gets no answer and will retry. */
function answerSafely(
  store: Store,
  config: Config,
  log: Logger,
  query: Buffer,
  transport: "udp" | "tcp",
): Buffer | null {
  try {
    return answerDnsQuery(store, config, query, transport);
  } catch (err) {
    log.error("dns.query_failed", { transport, error: err });
    return null;
  }
}

function handleTcpConnection(store: Store, config: Config, log: Logger, socket: net.Socket): void {
  socket.setTimeout(TCP_IDLE_TIMEOUT_MS, () => socket.destroy());
  // Resets and the like are routine on the internet and only concern this connection.
  socket.on("error", () => socket.destroy());

  // Each message is preceded by a 2-byte length (RFC 1035 section 4.2.2), and a client may send
  // several messages on one connection. Complete messages are answered as soon as they arrive,
  // so what stays buffered is at most one incomplete message: under 2 + 65535 bytes plus the
  // chunk that just arrived. That bounds what a client can make us hold.
  let pending: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const length = pending.readUInt16BE(0);
      if (pending.length < 2 + length) break;
      const query = pending.subarray(2, 2 + length);
      pending = pending.subarray(2 + length);

      const response = answerSafely(store, config, log, query, "tcp");
      if (response !== null) {
        const frame = Buffer.alloc(2 + response.length);
        frame.writeUInt16BE(response.length, 0);
        response.copy(frame, 2);
        socket.write(frame);
      }
    }
    // Copy the remainder so it does not pin a large chunk in memory.
    if (pending.length > 0) pending = Buffer.from(pending);

    if (socket.writableLength > TCP_MAX_WRITE_BACKLOG) {
      socket.pause();
      socket.once("drain", () => socket.resume());
    }
  });
}

/**
 * Listen on config.bindAddress:config.dnsPort for UDP and TCP. Port 0 picks ephemeral ports
 * (different ones for UDP and TCP), for tests.
 */
export async function startDnsServer(
  store: Store,
  config: Config,
  log: Logger,
): Promise<DnsServer> {
  const udp = dgram.createSocket("udp4");
  udp.on("message", (message, remote) => {
    const response = answerSafely(store, config, log, message, "udp");
    if (response === null) return;
    udp.send(response, remote.port, remote.address, (err) => {
      if (err) log.error("dns.udp_send_failed", { error: err });
    });
  });
  await new Promise<void>((resolve, reject) => {
    udp.once("error", reject);
    udp.bind(config.dnsPort, config.bindAddress, () => {
      udp.off("error", reject);
      resolve();
    });
  });
  udp.on("error", (err) => log.error("dns.udp_error", { error: err }));

  const connections = new Set<net.Socket>();
  const tcp = net.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    handleTcpConnection(store, config, log, socket);
  });
  tcp.maxConnections = TCP_MAX_CONNECTIONS;
  try {
    await new Promise<void>((resolve, reject) => {
      tcp.once("error", reject);
      tcp.listen(config.dnsPort, config.bindAddress, () => {
        tcp.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    udp.close();
    throw err;
  }
  tcp.on("error", (err) => log.error("dns.tcp_error", { error: err }));

  return {
    udpPort: udp.address().port,
    tcpPort: (tcp.address() as net.AddressInfo).port,
    async close() {
      for (const socket of connections) socket.destroy();
      await Promise.all([
        new Promise<void>((resolve) => udp.close(() => resolve())),
        new Promise<void>((resolve) => tcp.close(() => resolve())),
      ]);
    },
  };
}
