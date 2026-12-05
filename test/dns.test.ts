import assert from "node:assert/strict";
import dgram from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import dnsPacket from "dns-packet";
import type { Answer, DecodedPacket, RecordType } from "dns-packet";

import { makeConfig } from "../src/config.ts";
import { answerDnsQuery, startDnsServer } from "../src/dns.ts";
import { nullLogger } from "../src/log.ts";
import { Store } from "../src/store.ts";

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);
const KEY_C = "c".repeat(40);

const config = makeConfig({
  baseDomain: "sandcats.io",
  nameservers: ["sandcats-ns1.sandstorm.io", "sandcats-ns2.sandstorm.io"],
  soaMailbox: "hostmaster.sandcats.io",
  apexIp: "104.197.28.173",
  staticRecords: [
    { name: "sandcats.io", type: "MX", value: "mx.sendgrid.net", priority: 10 },
    { name: "em7236.sandcats.io", type: "CNAME", value: "u123.wl.sendgrid.net" },
    { name: "s1._domainkey.sandcats.io", type: "CNAME", value: "s1.domainkey.u123.wl.sendgrid.net" },
  ],
  ttl: 60,
  bindAddress: "127.0.0.1",
  dnsPort: 0,
  dbPath: ":memory:",
  tlsCertPath: "unused",
  tlsKeyPath: "unused",
  emailFrom: "support@example.com",
});

function makeStore() {
  const store = new Store(":memory:", () => 1_000_000);
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });
  store.createHost({ hostname: "dropped", pubkey: KEY_B, email: "b@example.com", ip: null });
  store.createHost({ hostname: "blocked", pubkey: KEY_C, email: "c@example.com", ip: "5.6.7.8" });
  store.setBlocked("blocked", true);
  return store;
}

interface QueryOptions {
  id?: number;
  edns?: { udpPayloadSize?: number; version?: number; doBit?: boolean };
  transport?: "udp" | "tcp";
}

function encodeQuery(name: string, type: string, options: QueryOptions = {}): Buffer {
  const additionals: Answer[] = [];
  if (options.edns) {
    additionals.push({
      type: "OPT",
      name: ".",
      udpPayloadSize: options.edns.udpPayloadSize ?? 1232,
      extendedRcode: 0,
      ednsVersion: options.edns.version ?? 0,
      flags: options.edns.doBit ? dnsPacket.DNSSEC_OK : 0,
      flag_do: options.edns.doBit ?? false,
      options: [],
    });
  }
  return dnsPacket.encode({
    type: "query",
    id: options.id ?? 4242,
    flags: dnsPacket.RECURSION_DESIRED,
    // dns-packet accepts any type name it knows (e.g. "ANY"), not just those in its typings.
    questions: [{ name, type: type as RecordType, class: "IN" }],
    additionals,
  });
}

function ask(store: Store, name: string, type: string, options: QueryOptions = {}): DecodedPacket {
  const response = answerDnsQuery(store, config, encodeQuery(name, type, options), options.transport ?? "udp");
  assert.ok(response, "expected a response");
  return dnsPacket.decode(response);
}

function rcodeOf(packet: DecodedPacket): string {
  return (packet as unknown as { rcode: string }).rcode;
}

/** Check a NODATA response: NOERROR, authoritative, empty answer, SOA in authority. */
function assertNoData(packet: DecodedPacket): void {
  assert.equal(rcodeOf(packet), "NOERROR");
  assert.equal(packet.flag_aa, true);
  assert.deepEqual(packet.answers, []);
  assert.equal(packet.authorities?.length, 1);
  assert.equal(packet.authorities?.[0]?.type, "SOA");
  assert.equal(packet.authorities?.[0]?.name, "sandcats.io");
}

function assertNxDomain(packet: DecodedPacket): void {
  assert.equal(rcodeOf(packet), "NXDOMAIN");
  assert.equal(packet.flag_aa, true);
  assert.deepEqual(packet.answers, []);
  assert.equal(packet.authorities?.length, 1);
  assert.equal(packet.authorities?.[0]?.type, "SOA");
}

function dataOf(packet: DecodedPacket): unknown[] {
  return (packet.answers ?? []).map((answer) => (answer as { data: unknown }).data);
}

function txtStrings(packet: DecodedPacket): string[] {
  return (packet.answers ?? []).map((answer) =>
    ((answer as { data: Buffer[] }).data).map((b) => b.toString()).join(""),
  );
}

// --- Zone contents --------------------------------------------------------------------------

test("apex SOA", () => {
  const before = Math.floor(Date.now() / 1000);
  const packet = ask(makeStore(), "sandcats.io", "SOA");
  assert.equal(rcodeOf(packet), "NOERROR");
  assert.equal(packet.flag_aa, true);
  assert.equal(packet.answers?.length, 1);
  const soa = packet.answers![0] as unknown as { name: string; ttl: number; data: Record<string, unknown> };
  assert.equal(soa.name, "sandcats.io");
  assert.equal(soa.ttl, 60);
  assert.equal(soa.data.mname, "sandcats-ns1.sandstorm.io");
  assert.equal(soa.data.rname, "hostmaster.sandcats.io");
  assert.ok((soa.data.serial as number) >= before && (soa.data.serial as number) <= before + 5);
  assert.equal(soa.data.refresh, 60);
  assert.equal(soa.data.retry, 60);
  assert.equal(soa.data.expire, 604800);
  assert.equal(soa.data.minimum, 3600);
});

test("apex NS, A and MX", () => {
  const store = makeStore();
  assert.deepEqual(dataOf(ask(store, "sandcats.io", "NS")), [
    "sandcats-ns1.sandstorm.io",
    "sandcats-ns2.sandstorm.io",
  ]);
  assert.deepEqual(dataOf(ask(store, "sandcats.io", "A")), ["104.197.28.173"]);
  assert.deepEqual(dataOf(ask(store, "sandcats.io", "MX")), [
    { preference: 10, exchange: "mx.sendgrid.net" },
  ]);
  assertNoData(ask(store, "sandcats.io", "AAAA"));
  assertNoData(ask(store, "sandcats.io", "TXT"));
});

test("static CNAME is returned for any type; its parent is NODATA", () => {
  const store = makeStore();
  for (const type of ["CNAME", "A", "TXT", "CAA"]) {
    const packet = ask(store, "s1._domainkey.sandcats.io", type);
    assert.equal(rcodeOf(packet), "NOERROR");
    assert.equal(packet.answers?.[0]?.type, "CNAME");
    assert.deepEqual(dataOf(packet), ["s1.domainkey.u123.wl.sendgrid.net"]);
  }
  assert.deepEqual(dataOf(ask(store, "em7236.sandcats.io", "A")), ["u123.wl.sendgrid.net"]);
  assertNoData(ask(store, "_domainkey.sandcats.io", "TXT"));
  assertNxDomain(ask(store, "s3._domainkey.sandcats.io", "TXT"));
});

test("live host answers A, at its name and at any depth below", () => {
  const store = makeStore();
  for (const name of [
    "alice.sandcats.io",
    "x.alice.sandcats.io",
    "a.b.c.alice.sandcats.io",
    "_acme-challenge.alice.sandcats.io",
    "x._acme-challenge.alice.sandcats.io",
  ]) {
    const packet = ask(store, name, "A");
    assert.equal(rcodeOf(packet), "NOERROR", name);
    assert.equal(packet.flag_aa, true);
    assert.equal(packet.answers?.length, 1);
    assert.equal(packet.answers?.[0]?.name, name);
    assert.equal(packet.answers?.[0]?.type, "A");
    assert.equal((packet.answers?.[0] as { ttl: number }).ttl, 60);
    assert.deepEqual(dataOf(packet), ["1.2.3.4"]);
    assert.deepEqual(packet.authorities, []);
  }
});

test("other types at a live host's names are NODATA, not NXDOMAIN", () => {
  // Let's Encrypt asks for CAA at every name it validates; NXDOMAIN or SERVFAIL here would
  // break issuance.
  const store = makeStore();
  assertNoData(ask(store, "alice.sandcats.io", "AAAA"));
  assertNoData(ask(store, "alice.sandcats.io", "CAA"));
  assertNoData(ask(store, "alice.sandcats.io", "MX"));
  assertNoData(ask(store, "alice.sandcats.io", "TXT"));
  assertNoData(ask(store, "x.alice.sandcats.io", "CAA"));
  assertNoData(ask(store, "x.alice.sandcats.io", "TXT"));
  assertNoData(ask(store, "_acme-challenge.alice.sandcats.io", "CAA"));
});

test("TXT at _acme-challenge returns every value, and is NODATA when there are none", () => {
  const store = makeStore();
  assertNoData(ask(store, "_acme-challenge.alice.sandcats.io", "TXT"));

  store.addTxt("alice", "first-challenge-value");
  store.addTxt("alice", "second-challenge-value");
  const packet = ask(store, "_acme-challenge.alice.sandcats.io", "TXT");
  assert.equal(rcodeOf(packet), "NOERROR");
  assert.equal(packet.flag_aa, true);
  assert.deepEqual(txtStrings(packet).sort(), ["first-challenge-value", "second-challenge-value"]);
  for (const answer of packet.answers ?? []) {
    assert.equal(answer.name, "_acme-challenge.alice.sandcats.io");
    assert.equal(answer.type, "TXT");
  }

  // TXT values are only published at _acme-challenge, not at the host or deeper names.
  assertNoData(ask(store, "alice.sandcats.io", "TXT"));
  assertNoData(ask(store, "x._acme-challenge.alice.sandcats.io", "TXT"));
});

test("unknown, dropped and blocked hosts are NXDOMAIN with SOA", () => {
  const store = makeStore();
  store.addTxt("blocked", "value");
  for (const name of [
    "nobody.sandcats.io",
    "x.nobody.sandcats.io",
    "dropped.sandcats.io",
    "x.dropped.sandcats.io",
    "_acme-challenge.dropped.sandcats.io",
    "blocked.sandcats.io",
    "_acme-challenge.blocked.sandcats.io",
  ]) {
    for (const type of ["A", "TXT", "CAA"]) {
      const packet = ask(store, name, type);
      assertNxDomain(packet);
      assert.equal(packet.authorities?.[0]?.name, "sandcats.io");
    }
  }
});

test("mixed-case query is matched case-insensitively and echoed exactly", () => {
  const store = makeStore();
  store.addTxt("alice", "v");
  const name = "_AcMe-ChAlLeNgE.aLiCe.SaNdCaTs.Io";
  const packet = ask(store, name, "TXT");
  assert.equal(packet.questions?.[0]?.name, name);
  assert.equal(packet.answers?.[0]?.name, name);
  assert.deepEqual(txtStrings(packet), ["v"]);

  const a = ask(store, "X.AlIcE.sAnDcAtS.iO", "A");
  assert.equal(a.questions?.[0]?.name, "X.AlIcE.sAnDcAtS.iO");
  assert.equal(a.answers?.[0]?.name, "X.AlIcE.sAnDcAtS.iO");
  assert.deepEqual(dataOf(a), ["1.2.3.4"]);

  // The negative answer's SOA owner is the zone apex, as spelled in the query.
  const nodata = ask(store, "AlIcE.SandCats.IO", "AAAA");
  assert.equal(nodata.questions?.[0]?.name, "AlIcE.SandCats.IO");
  assert.equal(nodata.authorities?.[0]?.name, "SandCats.IO");
  assert.equal(nodata.authorities?.[0]?.type, "SOA");
});

test("out-of-zone names are REFUSED and not authoritative", () => {
  const store = makeStore();
  for (const name of ["example.com", "alice.sandcats.com", "sandcats.io.evil.com", "io", "."]) {
    const packet = ask(store, name, "A");
    assert.equal(rcodeOf(packet), "REFUSED", name);
    assert.equal(packet.flag_aa, false);
    assert.deepEqual(packet.answers, []);
  }
  // "xsandcats.io" shares a suffix as a string but not as labels.
  assert.equal(rcodeOf(ask(store, "xsandcats.io", "A")), "REFUSED");
});

test("header flags: QR, AA, RD copied, RA clear, ID echoed", () => {
  const store = makeStore();
  const packet = ask(store, "alice.sandcats.io", "A", { id: 0xbeef });
  assert.equal(packet.id, 0xbeef);
  assert.equal(packet.type, "response");
  assert.equal(packet.flag_aa, true);
  assert.equal(packet.flag_rd, true);
  assert.equal(packet.flag_ra, false);
  assert.equal(packet.flag_tc, false);

  const noRd = encodeQuery("alice.sandcats.io", "A");
  noRd.writeUInt16BE(noRd.readUInt16BE(2) & ~dnsPacket.RECURSION_DESIRED, 2);
  const decoded = dnsPacket.decode(answerDnsQuery(store, config, noRd, "udp")!);
  assert.equal(decoded.flag_rd, false);
});

test("ANY is answered minimally with HINFO", () => {
  const store = makeStore();
  const packet = ask(store, "alice.sandcats.io", "ANY");
  assert.equal(rcodeOf(packet), "NOERROR");
  assert.equal(packet.answers?.length, 1);
  assert.equal(packet.answers?.[0]?.type, "HINFO");
  assert.deepEqual(dataOf(packet), [{ cpu: "RFC8482", os: "" }]);
  assert.equal(ask(store, "sandcats.io", "ANY").answers?.[0]?.type, "HINFO");
  assertNxDomain(ask(store, "nobody.sandcats.io", "ANY"));
});

test("zone transfers are refused", () => {
  const store = makeStore();
  assert.equal(rcodeOf(ask(store, "sandcats.io", "AXFR", { transport: "tcp" })), "REFUSED");
  assert.equal(rcodeOf(ask(store, "sandcats.io", "IXFR", { transport: "tcp" })), "REFUSED");
});

test("database changes are visible on the very next query", () => {
  const store = makeStore();
  assertNxDomain(ask(store, "dropped.sandcats.io", "A"));
  store.setIp("dropped", "9.9.9.9");
  assert.deepEqual(dataOf(ask(store, "dropped.sandcats.io", "A")), ["9.9.9.9"]);

  store.setIp("alice", "4.3.2.1");
  assert.deepEqual(dataOf(ask(store, "x.alice.sandcats.io", "A")), ["4.3.2.1"]);
  store.addTxt("alice", "token");
  assert.deepEqual(txtStrings(ask(store, "_acme-challenge.alice.sandcats.io", "TXT")), ["token"]);
  store.clearIp("alice");
  assertNxDomain(ask(store, "alice.sandcats.io", "A"));
  assertNxDomain(ask(store, "_acme-challenge.alice.sandcats.io", "TXT"));

  store.setBlocked("blocked", false);
  assert.deepEqual(dataOf(ask(store, "blocked.sandcats.io", "A")), ["5.6.7.8"]);
  store.setBlocked("blocked", true);
  assertNxDomain(ask(store, "blocked.sandcats.io", "A"));

});

test("changes made through another connection to the database file are seen at once", () => {
  // As the admin tool or the sqlite3 shell would make them, from another process.
  const dir = mkdtempSync(join(tmpdir(), "sandcats-dns-test-"));
  try {
    const path = join(dir, "test.db");
    const server = new Store(path);
    const admin = new Store(path);
    try {
      admin.createHost({ hostname: "carol", pubkey: KEY_A, email: "c@example.com", ip: "1.1.1.1" });
      assert.deepEqual(dataOf(ask(server, "carol.sandcats.io", "A")), ["1.1.1.1"]);
      admin.db.prepare("UPDATE hosts SET ip = '7.7.7.7' WHERE hostname = 'carol'").run();
      assert.deepEqual(dataOf(ask(server, "carol.sandcats.io", "A")), ["7.7.7.7"]);
      admin.addTxt("carol", "abc");
      assert.deepEqual(txtStrings(ask(server, "_acme-challenge.carol.sandcats.io", "TXT")), ["abc"]);
      admin.clearIp("carol");
      assertNxDomain(ask(server, "carol.sandcats.io", "A"));
    } finally {
      server.close();
      admin.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- EDNS and truncation --------------------------------------------------------------------

function optOf(packet: DecodedPacket) {
  const opts = (packet.additionals ?? []).filter((r) => r.type === "OPT");
  return opts as unknown as Array<{ udpPayloadSize: number; ednsVersion: number; extendedRcode: number; flag_do: boolean }>;
}

test("EDNS: OPT echoed only when the query had one, without the DO bit", () => {
  const store = makeStore();
  assert.deepEqual(optOf(ask(store, "alice.sandcats.io", "A")), []);

  const packet = ask(store, "alice.sandcats.io", "A", { edns: { udpPayloadSize: 4096, doBit: true } });
  const opts = optOf(packet);
  assert.equal(opts.length, 1);
  assert.equal(opts[0]!.udpPayloadSize, 1232);
  assert.equal(opts[0]!.ednsVersion, 0);
  assert.equal(opts[0]!.extendedRcode, 0);
  assert.equal(opts[0]!.flag_do, false);
  assert.deepEqual(dataOf(packet), ["1.2.3.4"]);

  // Negative and refused answers carry the OPT too.
  assert.equal(optOf(ask(store, "nobody.sandcats.io", "A", { edns: {} })).length, 1);
  assert.equal(optOf(ask(store, "example.com", "A", { edns: {} })).length, 1);
});

test("EDNS: unknown version gets BADVERS", () => {
  const packet = ask(makeStore(), "alice.sandcats.io", "A", { edns: { version: 1 } });
  // BADVERS = 16: header rcode bits are 0, extended rcode in the OPT is 1.
  assert.equal(rcodeOf(packet), "NOERROR");
  assert.deepEqual(packet.answers, []);
  const opts = optOf(packet);
  assert.equal(opts.length, 1);
  assert.equal(opts[0]!.extendedRcode, 1);
  assert.equal(opts[0]!.ednsVersion, 0);
});

/** A store where alice has enough TXT data that the answer cannot fit in 512 bytes. */
function storeWithBigTxt(): Store {
  const store = makeStore();
  for (let i = 0; i < 6; i++) store.addTxt("alice", `${i}`.repeat(200));
  return store;
}

test("UDP truncation without EDNS sets TC; TCP returns everything", () => {
  const store = storeWithBigTxt();
  const query = encodeQuery("_acme-challenge.alice.sandcats.io", "TXT");

  const udpResponse = answerDnsQuery(store, config, query, "udp")!;
  assert.ok(udpResponse.length <= 512);
  const udp = dnsPacket.decode(udpResponse);
  assert.equal(udp.flag_tc, true);
  assert.equal(udp.id, 4242);
  assert.equal(udp.questions?.[0]?.name, "_acme-challenge.alice.sandcats.io");
  assert.deepEqual(udp.answers, []);
  assert.deepEqual(udp.authorities, []);

  const tcpResponse = answerDnsQuery(store, config, query, "tcp")!;
  assert.ok(tcpResponse.length > 1232);
  const tcp = dnsPacket.decode(tcpResponse);
  assert.equal(tcp.flag_tc, false);
  assert.equal(tcp.answers?.length, 6);
});

test("UDP size limit with EDNS is min(advertised, 1232), and never below 512", () => {
  const store = makeStore();
  // Four 200-byte values: about 900 bytes in total.
  for (let i = 0; i < 4; i++) store.addTxt("alice", `${i}`.repeat(200));
  const name = "_acme-challenge.alice.sandcats.io";

  const roomy = ask(store, name, "TXT", { edns: { udpPayloadSize: 4096 } });
  assert.equal(roomy.flag_tc, false);
  assert.equal(roomy.answers?.length, 4);

  const tight = ask(store, name, "TXT", { edns: { udpPayloadSize: 800 } });
  assert.equal(tight.flag_tc, true);
  assert.deepEqual(tight.answers, []);
  assert.equal(optOf(tight).length, 1);

  // An advertised size below 512 is treated as 512, so a small answer still fits.
  const small = ask(store, "alice.sandcats.io", "A", { edns: { udpPayloadSize: 100 } });
  assert.equal(small.flag_tc, false);
  assert.deepEqual(dataOf(small), ["1.2.3.4"]);

  // Over UDP with EDNS, nothing larger than 1232 bytes is sent even if the client offers more.
  const big = storeWithBigTxt();
  const capped = answerDnsQuery(big, config, encodeQuery(name, "TXT", { edns: { udpPayloadSize: 65000 } }), "udp")!;
  assert.ok(capped.length <= 1232);
  assert.equal(dnsPacket.decode(capped).flag_tc, true);
});

test("TXT values longer than 255 bytes are split into several strings", () => {
  const store = makeStore();
  store.addTxt("alice", "x".repeat(300));
  const packet = ask(store, "_acme-challenge.alice.sandcats.io", "TXT", { transport: "tcp" });
  const data = (packet.answers?.[0] as { data: Buffer[] }).data;
  assert.deepEqual(data.map((b) => b.length), [255, 45]);
});

// --- Malformed and unusual queries ----------------------------------------------------------

test("responses are dropped, other opcodes get NOTIMP", () => {
  const store = makeStore();
  const response = encodeQuery("alice.sandcats.io", "A");
  response.writeUInt16BE(response.readUInt16BE(2) | 0x8000, 2);
  assert.equal(answerDnsQuery(store, config, response, "udp"), null);

  const notify = encodeQuery("sandcats.io", "SOA");
  notify.writeUInt16BE((notify.readUInt16BE(2) & ~0x7800) | (4 << 11), 2); // opcode NOTIFY
  const packet = dnsPacket.decode(answerDnsQuery(store, config, notify, "udp")!);
  assert.equal(rcodeOf(packet), "NOTIMP");
  assert.equal(packet.type, "response");
  assert.equal(packet.id, 4242);
});

test("class other than IN or ANY is REFUSED; ANY class is treated as IN", () => {
  const store = makeStore();
  const chaos = encodeQuery("alice.sandcats.io", "TXT");
  chaos.writeUInt16BE(3, chaos.length - 2); // CH
  const packet = dnsPacket.decode(answerDnsQuery(store, config, chaos, "udp")!);
  assert.equal(rcodeOf(packet), "REFUSED");
  assert.equal(packet.flag_aa, false);

  const anyClass = encodeQuery("alice.sandcats.io", "A");
  anyClass.writeUInt16BE(255, anyClass.length - 2);
  assert.deepEqual(dataOf(dnsPacket.decode(answerDnsQuery(store, config, anyClass, "udp")!)), [
    "1.2.3.4",
  ]);
});

test("QDCOUNT other than 1 is FORMERR with the same ID", () => {
  const store = makeStore();
  const none = encodeQuery("alice.sandcats.io", "A", { id: 77 }).subarray(0, 12);
  none.writeUInt16BE(0, 4);
  let packet = dnsPacket.decode(answerDnsQuery(store, config, none, "udp")!);
  assert.equal(rcodeOf(packet), "FORMERR");
  assert.equal(packet.id, 77);

  const two = dnsPacket.encode({
    type: "query",
    id: 78,
    questions: [
      { name: "alice.sandcats.io", type: "A" },
      { name: "sandcats.io", type: "A" },
    ],
  });
  packet = dnsPacket.decode(answerDnsQuery(store, config, two, "udp")!);
  assert.equal(rcodeOf(packet), "FORMERR");
  assert.equal(packet.id, 78);
});

test("truncated and garbage packets never throw", () => {
  const store = makeStore();
  store.addTxt("alice", "v");
  assert.equal(answerDnsQuery(store, config, Buffer.alloc(0), "udp"), null);
  assert.equal(answerDnsQuery(store, config, Buffer.alloc(11), "udp"), null);

  // Every prefix of some valid queries.
  const queries = [
    encodeQuery("_acme-challenge.alice.sandcats.io", "TXT", { edns: { udpPayloadSize: 4096 } }),
    encodeQuery("x.alice.sandcats.io", "A"),
    encodeQuery("sandcats.io", "SOA", { edns: {} }),
  ];
  for (const query of queries) {
    for (let length = 0; length <= query.length; length++) {
      const prefix = query.subarray(0, length);
      const response = answerDnsQuery(store, config, prefix, "udp");
      if (length < 12) assert.equal(response, null);
      if (response) dnsPacket.decode(response); // must be well-formed
      if (length > 12 && length < query.length && response) {
        // Anything shorter than the full query is missing part of a record.
        const rcode = rcodeOf(dnsPacket.decode(response));
        assert.equal(rcode, "FORMERR", `length ${length}`);
      }
    }
  }

  // A compression pointer in the question name, a reserved label type, and an over-long name.
  const pointer = Buffer.from(queries[1]!);
  pointer[12] = 0xc0;
  pointer[13] = 0x0c;
  assert.equal(rcodeOf(dnsPacket.decode(answerDnsQuery(store, config, pointer, "udp")!)), "FORMERR");
  const reserved = Buffer.from(queries[1]!);
  reserved[12] = 0x41;
  assert.equal(rcodeOf(dnsPacket.decode(answerDnsQuery(store, config, reserved, "udp")!)), "FORMERR");
  const longName = Buffer.concat([
    queries[1]!.subarray(0, 12),
    Buffer.from(Array.from({ length: 5 }, () => [63, ...Buffer.alloc(63, 0x61)]).flat()),
    Buffer.from([0, 0, 1, 0, 1]),
  ]);
  assert.equal(rcodeOf(dnsPacket.decode(answerDnsQuery(store, config, longName, "udp")!)), "FORMERR");

  // Random bytes, and random corruption of valid queries. Use a seeded generator so a
  // failure is reproducible.
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  for (let i = 0; i < 20000; i++) {
    let buf: Buffer;
    if (i % 2 === 0) {
      buf = Buffer.alloc(Math.floor(random() * 300));
      for (let j = 0; j < buf.length; j++) buf[j] = Math.floor(random() * 256);
      buf[2] = buf[2]! & 0x7f; // mostly queries, so they get past the QR check
    } else {
      buf = Buffer.from(queries[i % queries.length]!);
      const flips = 1 + Math.floor(random() * 4);
      for (let j = 0; j < flips; j++) buf[Math.floor(random() * buf.length)] = Math.floor(random() * 256);
    }
    for (const transport of ["udp", "tcp"] as const) {
      const response = answerDnsQuery(store, config, buf, transport);
      if (response) {
        dnsPacket.decode(response);
        if (transport === "udp") assert.ok(response.length <= 1232);
      }
    }
  }
});

test("a label containing a dot byte is echoed byte for byte", () => {
  // dns-packet cannot represent this name as a string; our layout copies it verbatim.
  const store = makeStore();
  const query = Buffer.concat([
    Buffer.from([0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]),
    Buffer.from([3, 0x61, 0x2e, 0x62]), // "a.b" as one label
    Buffer.from([5, ...Buffer.from("alice"), 8, ...Buffer.from("sandcats"), 2, ...Buffer.from("io"), 0]),
    Buffer.from([0, 1, 0, 1]),
  ]);
  const response = answerDnsQuery(store, config, query, "udp")!;
  // Question section identical to the query's.
  assert.deepEqual(response.subarray(12, query.length), query.subarray(12));
  // One answer, owned by a pointer to the question name, holding alice's address.
  assert.equal(response.readUInt16BE(6), 1);
  assert.deepEqual(response.subarray(query.length, query.length + 2), Buffer.from([0xc0, 0x0c]));
  assert.deepEqual(response.subarray(response.length - 4), Buffer.from([1, 2, 3, 4]));
});

// --- Over real sockets ----------------------------------------------------------------------

function udpExchange(port: number, query: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("UDP timeout"));
    }, 2000);
    socket.on("message", (message) => {
      clearTimeout(timer);
      socket.close();
      resolve(message);
    });
    socket.send(query, port, "127.0.0.1");
  });
}

/**
 * Send several framed queries on one TCP connection and collect `expected` responses (by
 * default one per query).
 */
function tcpExchange(
  port: number,
  queries: Buffer[],
  { splitWrites = false, expected = queries.length } = {},
): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const responses: Buffer[] = [];
    let pending = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("TCP timeout"));
    }, 2000);
    socket.on("error", reject);
    socket.on("connect", () => {
      const framed = Buffer.concat(
        queries.map((query) => {
          const length = Buffer.alloc(2);
          length.writeUInt16BE(query.length);
          return Buffer.concat([length, query]);
        }),
      );
      if (splitWrites) {
        // One byte at a time, to exercise reassembly of partial frames.
        let i = 0;
        const writeNext = () => {
          if (i < framed.length) socket.write(framed.subarray(i, ++i), writeNext);
        };
        writeNext();
      } else {
        socket.write(framed);
      }
    });
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2 && pending.length >= 2 + pending.readUInt16BE(0)) {
        const length = pending.readUInt16BE(0);
        responses.push(pending.subarray(2, 2 + length));
        pending = pending.subarray(2 + length);
      }
      if (responses.length === expected) {
        clearTimeout(timer);
        socket.end();
        resolve(responses);
      }
    });
  });
}

test("server: UDP and TCP on ephemeral ports", async () => {
  const store = storeWithBigTxt();
  const server = await startDnsServer(store, config, nullLogger);
  try {
    assert.ok(server.udpPort > 0);
    assert.ok(server.tcpPort > 0);

    // UDP: a plain answer, then the big TXT set truncated.
    const a = dnsPacket.decode(await udpExchange(server.udpPort, encodeQuery("A.Alice.Sandcats.IO", "A", { id: 1 })));
    assert.equal(a.id, 1);
    assert.equal(a.answers?.[0]?.name, "A.Alice.Sandcats.IO");
    assert.deepEqual(dataOf(a), ["1.2.3.4"]);

    const txtQuery = encodeQuery("_acme-challenge.alice.sandcats.io", "TXT", { id: 2 });
    const truncated = dnsPacket.decode(await udpExchange(server.udpPort, txtQuery));
    assert.equal(truncated.flag_tc, true);
    assert.deepEqual(truncated.answers, []);

    // Garbage over UDP is ignored and the server keeps working.
    await new Promise<void>((resolve) => {
      const socket = dgram.createSocket("udp4");
      socket.send(Buffer.from([1, 2, 3]), server.udpPort, "127.0.0.1", () => {
        socket.close();
        resolve();
      });
    });

    // TCP: several queries on one connection, the big one answered in full.
    const [full, soa, nx] = await tcpExchange(server.tcpPort, [
      txtQuery,
      encodeQuery("sandcats.io", "SOA", { id: 3 }),
      encodeQuery("nobody.sandcats.io", "A", { id: 4 }),
    ]);
    const fullPacket = dnsPacket.decode(full!);
    assert.equal(fullPacket.id, 2);
    assert.equal(fullPacket.flag_tc, false);
    assert.equal(fullPacket.answers?.length, 6);
    assert.equal(dnsPacket.decode(soa!).answers?.[0]?.type, "SOA");
    assert.equal(rcodeOf(dnsPacket.decode(nx!)), "NXDOMAIN");

    // TCP with frames split across many writes.
    const [split] = await tcpExchange(server.tcpPort, [encodeQuery("alice.sandcats.io", "A", { id: 5 })], {
      splitWrites: true,
    });
    assert.deepEqual(dataOf(dnsPacket.decode(split!)), ["1.2.3.4"]);

    // A database change is visible to the next query over the network too.
    store.setIp("alice", "8.8.4.4");
    const changed = dnsPacket.decode(await udpExchange(server.udpPort, encodeQuery("alice.sandcats.io", "A")));
    assert.deepEqual(dataOf(changed), ["8.8.4.4"]);
  } finally {
    await server.close();
  }
});

test("server: a TCP client that resets or sends garbage does not disturb others", async () => {
  const store = makeStore();
  const server = await startDnsServer(store, config, nullLogger);
  try {
    // Reset mid-frame.
    await new Promise<void>((resolve) => {
      const socket = net.connect(server.tcpPort, "127.0.0.1", () => {
        socket.write(Buffer.from([0x01, 0x00, 0xff]));
        socket.resetAndDestroy();
        resolve();
      });
    });
    // A frame of garbage: no response, connection stays usable for a real query.
    const garbage = Buffer.from([1, 2, 3]);
    const responses = await tcpExchange(
      server.tcpPort,
      [garbage, encodeQuery("alice.sandcats.io", "A", { id: 9 })],
      { expected: 1 },
    );
    assert.equal(responses.length, 1);
    assert.equal(dnsPacket.decode(responses[0]!).id, 9);

    const viaUdp = dnsPacket.decode(await udpExchange(server.udpPort, encodeQuery("alice.sandcats.io", "A")));
    assert.deepEqual(dataOf(viaUdp), ["1.2.3.4"]);
  } finally {
    await server.close();
  }
});
