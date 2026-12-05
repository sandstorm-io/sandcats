// Convert the legacy MongoDB `userRegistrations` collection into a new SQLite database.
//
// Usage:
//   node tools/import-legacy.ts --input users.json --output sandcats.db
//       [--pdns-records records.tsv] [--base-domain sandcats.io] [--force]
//       [--on-duplicate-pubkey=skip-all|keep-first] [--on-duplicate-hostname=keep-first]
//       [--on-invalid=skip]
//
// The input is the output of `mongoexport --collection userRegistrations` (one JSON document
// per line, or a JSON array if --jsonArray was used). Only hostname, ipAddress, publicKeyId and
// emailAddress are read; everything else (recovery tokens included) is ignored.
//
// Problems (invalid fields, duplicate hostnames, duplicate keys) are all collected and
// reported together. If there are any, nothing is written unless a resolution flag covers
// each kind. Email addresses are never printed.
//
// Exit status: 0 on success, 1 if problems or an error stopped the import, 2 on bad usage.

import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";

import { Store } from "../src/store.ts";

const HOSTNAME_RE = /^[0-9a-z-]{1,20}$/;
const PUBKEY_RE = /^[0-9a-f]{40}$/;
const IPV4_RE = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/;

/** At most this many example hostnames are listed per PowerDNS cross-check warning. */
const MAX_EXAMPLES = 20;

export interface ImportOptions {
  onDuplicatePubkey?: "skip-all" | "keep-first";
  onDuplicateHostname?: "keep-first";
  onInvalid?: "skip";
}

/** One document from the export, after parsing. */
interface SourceRow {
  /** 1-based position in the input: line number for JSON lines, element number for an array. */
  position: number;
  doc: unknown;
}

/** A row whose fields all passed validation. */
export interface Candidate {
  position: number;
  hostname: string;
  pubkey: string;
  email: string;
  ip: string | null;
}

interface InvalidRow {
  position: number;
  /** The hostname, if it is valid (another field was not). */
  hostname: string | null;
  reasons: string[];
}

export interface ImportPlan {
  rowsRead: number;
  /** The hosts to write. */
  hosts: Candidate[];
  /** Report lines describing problems and resolutions. */
  report: string[];
  /** True if there are problems that no resolution flag covers. */
  blocked: boolean;
  skippedInvalid: number;
  skippedDuplicateHostname: number;
  skippedDuplicatePubkey: number;
}

// --- Parsing -------------------------------------------------------------------------------

/**
 * Split the export into documents. A line (or array element) that is not valid JSON becomes a
 * row with `doc` undefined, which validation reports as invalid.
 */
export function parseExport(text: string): SourceRow[] {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("[")) {
    // A JSON array: if it does not parse, there is nothing sensible to recover.
    const array = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(array)) throw new Error("input looks like a JSON array but is not one");
    return array.map((doc, i) => ({ position: i + 1, doc }));
  }

  const rows: SourceRow[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (line === "") continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      doc = undefined;
    }
    rows.push({ position: i + 1, doc });
  }
  return rows;
}

// --- Validation and resolution ---------------------------------------------------------------

function describeValue(value: unknown): string {
  if (value === undefined) return "missing";
  return JSON.stringify(value);
}

/** Lines that mention hostnames: no email addresses, ever. */
function formatHostList(hostnames: string[]): string {
  return hostnames.join(", ");
}

/**
 * Validate every row, find duplicates, and apply the resolution policies. Pure: does not
 * touch the filesystem.
 */
export function planImport(rows: SourceRow[], options: ImportOptions): ImportPlan {
  const report: string[] = [];
  const valid: Candidate[] = [];
  const invalid: InvalidRow[] = [];
  const lowercased: string[] = [];

  for (const { position, doc } of rows) {
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
      invalid.push({ position, hostname: null, reasons: ["not a JSON object"] });
      continue;
    }
    const record = doc as Record<string, unknown>;
    const reasons: string[] = [];

    const rawHostname = record.hostname;
    let hostname = "";
    let validHostname: string | null = null;
    if (typeof rawHostname === "string") {
      hostname = rawHostname.toLowerCase();
      if (HOSTNAME_RE.test(hostname)) {
        validHostname = hostname;
        if (hostname !== rawHostname) lowercased.push(hostname);
      } else {
        reasons.push(`hostname ${JSON.stringify(rawHostname)} is not 1-20 of [0-9a-z-]`);
      }
    } else {
      reasons.push(`hostname is ${describeValue(rawHostname)}`);
    }

    const pubkey = record.publicKeyId;
    if (typeof pubkey !== "string" || !PUBKEY_RE.test(pubkey)) {
      reasons.push(`publicKeyId ${describeValue(pubkey)} is not 40 lowercase hex characters`);
    }

    let ip: string | null = null;
    const rawIp = record.ipAddress;
    if (rawIp === undefined || rawIp === null || rawIp === "") {
      ip = null;
    } else if (typeof rawIp === "string" && IPV4_RE.test(rawIp)) {
      ip = rawIp;
    } else {
      reasons.push(`ipAddress ${describeValue(rawIp)} is not a dotted-quad IPv4 address`);
    }

    // Never print the email value: only say what is wrong with it.
    const email = record.emailAddress;
    if (typeof email !== "string" || email.trim() === "") {
      reasons.push(email === undefined ? "emailAddress is missing" : "emailAddress is empty or not a string");
    }

    if (reasons.length > 0) {
      invalid.push({ position, hostname: validHostname, reasons });
    } else {
      valid.push({ position, hostname, pubkey: pubkey as string, email: email as string, ip });
    }
  }

  let blocked = false;

  if (lowercased.length > 0) {
    report.push(`NOTE: ${lowercased.length} hostname(s) contained capital letters and were lowercased:`);
    report.push(`  ${formatHostList(lowercased)}`);
  }

  // Invalid rows.
  if (invalid.length > 0) {
    report.push(`PROBLEM: ${invalid.length} row(s) with invalid fields:`);
    for (const row of invalid) {
      const which = row.hostname === null ? `row ${row.position}` : `row ${row.position} (${row.hostname})`;
      report.push(`  ${which}: ${row.reasons.join("; ")}`);
    }
    if (options.onInvalid === "skip") {
      report.push(`  RESOLVED by --on-invalid=skip: these ${invalid.length} row(s) are not imported.`);
    } else {
      report.push("  UNRESOLVED: fix the data, or pass --on-invalid=skip to leave these rows out.");
      blocked = true;
    }
  }

  // Duplicate hostnames, among valid rows.
  let skippedDuplicateHostname = 0;
  let afterHostnames: Candidate[] = valid;
  const byHostname = groupBy(valid, (c) => c.hostname);
  const hostnameDups = [...byHostname.values()].filter((group) => group.length > 1);
  if (hostnameDups.length > 0) {
    report.push(`PROBLEM: ${hostnameDups.length} hostname(s) appear in more than one row:`);
    for (const group of hostnameDups) {
      const positions = group.map((c) => c.position).join(", ");
      report.push(`  ${group[0]!.hostname}: rows ${positions}`);
    }
    if (options.onDuplicateHostname === "keep-first") {
      const dropped = new Set<Candidate>();
      for (const group of hostnameDups) for (const c of group.slice(1)) dropped.add(c);
      skippedDuplicateHostname = dropped.size;
      afterHostnames = valid.filter((c) => !dropped.has(c));
      report.push(
        `  RESOLVED by --on-duplicate-hostname=keep-first: kept the first row of each, ` +
          `skipped ${dropped.size} later row(s).`,
      );
    } else {
      report.push("  UNRESOLVED: fix the data, or pass --on-duplicate-hostname=keep-first.");
      blocked = true;
    }
  }

  // Duplicate keys, among the rows still in play.
  let skippedDuplicatePubkey = 0;
  let hosts: Candidate[] = afterHostnames;
  const byPubkey = groupBy(afterHostnames, (c) => c.pubkey);
  const pubkeyDups = [...byPubkey.values()].filter((group) => group.length > 1);
  if (pubkeyDups.length > 0) {
    report.push(`PROBLEM: ${pubkeyDups.length} key(s) own more than one hostname:`);
    for (const group of pubkeyDups) {
      report.push(`  ${group[0]!.pubkey}: ${formatHostList(group.map((c) => c.hostname))}`);
    }
    const dropped = new Set<Candidate>();
    if (options.onDuplicatePubkey === "keep-first") {
      for (const group of pubkeyDups) for (const c of group.slice(1)) dropped.add(c);
      report.push(
        `  RESOLVED by --on-duplicate-pubkey=keep-first: kept the first hostname of each key ` +
          `(in input order), skipped ${dropped.size} other(s).`,
      );
    } else if (options.onDuplicatePubkey === "skip-all") {
      for (const group of pubkeyDups) for (const c of group) dropped.add(c);
      report.push(
        `  RESOLVED by --on-duplicate-pubkey=skip-all: skipped all ${dropped.size} hostname(s) ` +
          `that share a key.`,
      );
    } else {
      report.push(
        "  UNRESOLVED: fix the data, or pass --on-duplicate-pubkey=keep-first or =skip-all.",
      );
      blocked = true;
    }
    skippedDuplicatePubkey = dropped.size;
    hosts = afterHostnames.filter((c) => !dropped.has(c));
  }

  return {
    rowsRead: rows.length,
    hosts,
    report,
    blocked,
    skippedInvalid: options.onInvalid === "skip" ? invalid.length : 0,
    skippedDuplicateHostname,
    skippedDuplicatePubkey,
  };
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

// --- PowerDNS cross-check ---------------------------------------------------------------------

/**
 * Compare the hosts to be imported with the A records in a dump of the legacy PowerDNS
 * `records` table (`name<TAB>type<TAB>content` per line). Returns warning lines; an empty
 * array means everything agrees.
 */
export function crossCheckPdns(hosts: Candidate[], tsv: string, baseDomain: string): string[] {
  const suffix = "." + baseDomain.toLowerCase().replace(/\.$/, "");
  // label -> set of addresses, for `<label>.<base>` and `*.<label>.<base>`.
  const plain = new Map<string, Set<string>>();
  const wildcard = new Map<string, Set<string>>();
  let aRecords = 0;
  const otherNames: string[] = [];

  for (const line of tsv.split("\n")) {
    if (line.trim() === "") continue;
    const [rawName, rawType, rawContent] = line.split("\t");
    if (rawName === undefined || rawType === undefined || rawContent === undefined) continue;
    if (rawType.trim().toUpperCase() !== "A") continue; // Also skips a "name type content" header.
    aRecords++;
    const name = rawName.trim().toLowerCase().replace(/\.$/, "");
    const content = rawContent.trim();
    if (!name.endsWith(suffix)) {
      otherNames.push(name);
      continue;
    }
    let rest = name.slice(0, -suffix.length);
    let target = plain;
    if (rest.startsWith("*.")) {
      rest = rest.slice(2);
      target = wildcard;
    }
    if (rest === "" || rest.includes(".")) {
      // The apex, or something that is not a per-host record.
      if (rest !== "") otherNames.push(name);
      continue;
    }
    let set = target.get(rest);
    if (!set) target.set(rest, (set = new Set()));
    set.add(content);
  }

  const missingPlain: string[] = [];
  const missingWildcard: string[] = [];
  const differentIp: string[] = [];
  const recordsForHostWithoutIp: string[] = [];
  const hostsByName = new Map(hosts.map((h) => [h.hostname, h]));

  for (const host of hosts) {
    const p = plain.get(host.hostname);
    const w = wildcard.get(host.hostname);
    if (host.ip === null) {
      if (p || w) recordsForHostWithoutIp.push(host.hostname);
      continue;
    }
    if (!p) missingPlain.push(host.hostname);
    if (!w) missingWildcard.push(host.hostname);
    const agrees = (set: Set<string> | undefined) =>
      set === undefined || (set.size === 1 && set.has(host.ip!));
    if (!agrees(p) || !agrees(w)) differentIp.push(host.hostname);
  }

  const orphans = new Set<string>();
  for (const label of [...plain.keys(), ...wildcard.keys()]) {
    if (!hostsByName.has(label)) orphans.add(label);
  }

  const warnings: string[] = [];
  const warn = (description: string, names: string[]) => {
    if (names.length === 0) return;
    const examples = names.slice(0, MAX_EXAMPLES).join(", ");
    const more = names.length > MAX_EXAMPLES ? `, ... (${names.length - MAX_EXAMPLES} more)` : "";
    warnings.push(`WARNING: ${names.length} ${description}:`);
    warnings.push(`  ${examples}${more}`);
  };
  warn(`imported host(s) with an IP have no A record at <host>${suffix}`, missingPlain);
  warn(`imported host(s) with an IP have no A record at *.<host>${suffix}`, missingWildcard);
  warn("imported host(s) whose PowerDNS A records hold a different or extra address", differentIp);
  warn("imported host(s) without an IP still have A records in PowerDNS", recordsForHostWithoutIp);
  warn("hostname(s) with A records in PowerDNS are not among the imported hosts", [...orphans]);
  warn("A record name(s) in PowerDNS are not of the form <host> or *.<host> under the base domain", otherNames);

  return [`PowerDNS cross-check: ${aRecords} A record(s) read.`, ...warnings];
}

// --- Writing ---------------------------------------------------------------------------------

function removeDatabaseFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(path + suffix, { force: true });
}

/**
 * Write the hosts to a new database at `path`, which must not exist. All hosts get
 * last_seen = `now`, blocked = 0, and no recovery token or TXT records.
 */
export function writeDatabase(path: string, hosts: Candidate[], now: number): void {
  const store = new Store(path, () => now);
  try {
    store.transaction(() => {
      for (const host of hosts) {
        store.createHost({ hostname: host.hostname, pubkey: host.pubkey, email: host.email, ip: host.ip });
      }
    });
    // Leave a single self-contained file (no -wal/-shm) so it can be renamed safely. The
    // server switches the file back to WAL mode when it opens it.
    store.db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    store.close();
  }
}

// --- Command line ----------------------------------------------------------------------------

export interface ImportArgs extends ImportOptions {
  input: string;
  output: string;
  pdnsRecords?: string;
  baseDomain: string;
  force: boolean;
}

/** Run the whole import. Writes report lines through `print`. Returns the exit status. */
export function runImport(
  args: ImportArgs,
  print: (line: string) => void,
  now: number = Math.floor(Date.now() / 1000),
): number {
  if (existsSync(args.output) && !args.force) {
    print(`ERROR: ${args.output} already exists. Pass --force to replace it.`);
    return 1;
  }

  const rows = parseExport(readFileSync(args.input, "utf8"));
  const plan = planImport(rows, args);
  for (const line of plan.report) print(line);

  if (args.pdnsRecords !== undefined) {
    for (const line of crossCheckPdns(plan.hosts, readFileSync(args.pdnsRecords, "utf8"), args.baseDomain)) {
      print(line);
    }
  }

  const withIp = plan.hosts.filter((h) => h.ip !== null).length;
  print("");
  print("Summary:");
  print(`  rows read:                          ${plan.rowsRead}`);
  print(`  skipped, invalid fields:            ${plan.skippedInvalid}`);
  print(`  skipped, duplicate hostname:        ${plan.skippedDuplicateHostname}`);
  print(`  skipped, duplicate key:             ${plan.skippedDuplicatePubkey}`);
  print(`  to import:                          ${plan.hosts.length} (${withIp} with IP, ${plan.hosts.length - withIp} without)`);

  if (plan.blocked) {
    print("");
    print(`NOT WRITTEN: there are unresolved problems (see above). ${args.output} was not created.`);
    return 1;
  }

  const tempPath = `${args.output}.import-${process.pid}.tmp`;
  removeDatabaseFiles(tempPath);
  try {
    writeDatabase(tempPath, plan.hosts, now);
    if (args.force) removeDatabaseFiles(args.output);
    renameSync(tempPath, args.output);
  } catch (err) {
    removeDatabaseFiles(tempPath);
    throw err;
  }
  print("");
  print(`Wrote ${plan.hosts.length} host(s) to ${args.output}, last seen ${new Date(now * 1000).toISOString()}.`);
  return 0;
}

const USAGE = `\
Usage: node tools/import-legacy.ts --input users.json --output sandcats.db [options]

  --input FILE                  mongoexport of userRegistrations (JSON lines or JSON array)
  --output FILE                 SQLite database to create
  --force                       replace --output if it exists
  --pdns-records FILE           TSV dump (name, type, content) of the legacy PowerDNS
                                records table, to cross-check IPs against
  --base-domain DOMAIN          zone for the cross-check (default sandcats.io)
  --on-invalid=skip             leave out rows with invalid fields
  --on-duplicate-hostname=keep-first
                                keep only the first row for each hostname
  --on-duplicate-pubkey=skip-all|keep-first
                                for a key owning several hostnames, skip them all, or keep
                                the first in input order

Without resolution flags, any problem stops the import and nothing is written. Run once
without flags, read the report, then decide.`;

export function main(argv: string[]): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        input: { type: "string" },
        output: { type: "string" },
        force: { type: "boolean", default: false },
        "pdns-records": { type: "string" },
        "base-domain": { type: "string", default: "sandcats.io" },
        "on-invalid": { type: "string" },
        "on-duplicate-hostname": { type: "string" },
        "on-duplicate-pubkey": { type: "string" },
        help: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    console.error(`error: ${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const usageError = (message: string) => {
    console.error(`error: ${message}\n\n${USAGE}`);
    return 2;
  };
  if (values.input === undefined) return usageError("--input is required");
  if (values.output === undefined) return usageError("--output is required");
  const onInvalid = values["on-invalid"];
  if (onInvalid !== undefined && onInvalid !== "skip") {
    return usageError("--on-invalid must be skip");
  }
  const onDupHost = values["on-duplicate-hostname"];
  if (onDupHost !== undefined && onDupHost !== "keep-first") {
    return usageError("--on-duplicate-hostname must be keep-first");
  }
  const onDupKey = values["on-duplicate-pubkey"];
  if (onDupKey !== undefined && onDupKey !== "skip-all" && onDupKey !== "keep-first") {
    return usageError("--on-duplicate-pubkey must be skip-all or keep-first");
  }

  try {
    return runImport(
      {
        input: values.input,
        output: values.output,
        force: values.force,
        pdnsRecords: values["pdns-records"],
        baseDomain: values["base-domain"],
        onInvalid,
        onDuplicateHostname: onDupHost,
        onDuplicatePubkey: onDupKey,
      },
      (line) => console.log(line),
    );
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
