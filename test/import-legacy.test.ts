import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../src/store.ts";
import { crossCheckPdns, runImport, type ImportArgs } from "../tools/import-legacy.ts";

const TOOL = new URL("../tools/import-legacy.ts", import.meta.url).pathname;
const NOW = 1_800_000_000;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sandcats-import-test-"));
  tempDirs.push(dir);
  return dir;
}

function key(n: number): string {
  return n.toString(16).padStart(40, "0");
}

interface Doc {
  _id?: string;
  hostname?: unknown;
  publicKeyId?: unknown;
  ipAddress?: unknown;
  emailAddress?: unknown;
  recoveryData?: unknown;
}

function doc(n: number, overrides: Partial<Doc> = {}): Doc {
  return {
    _id: `id${n}`,
    emailAddress: `user${n}@example.test`,
    hostname: `host${n}`,
    ipAddress: `198.51.100.${n % 250}`,
    publicKeyId: key(n),
    ...overrides,
  };
}

function jsonLines(docs: Doc[]): string {
  // mongoexport 2.4 puts spaces around colons; JSON.parse does not care either way.
  return docs.map((d) => JSON.stringify(d).replaceAll('":', '" : ')).join("\n") + "\n";
}

/** Run an import with files in a fresh temp dir. Returns exit status, output, and paths. */
function importDocs(
  input: string,
  options: Partial<ImportArgs> = {},
): { status: number; output: string; dir: string; dbPath: string } {
  const dir = tempDir();
  const inputPath = join(dir, "users.json");
  writeFileSync(inputPath, input);
  const dbPath = join(dir, "sandcats.db");
  const lines: string[] = [];
  const status = runImport(
    { input: inputPath, output: dbPath, baseDomain: "sandcats.io", force: false, ...options },
    (line) => lines.push(line),
    NOW,
  );
  return { status, output: lines.join("\n"), dir, dbPath };
}

test("happy path: JSON lines", () => {
  const docs = [
    doc(1),
    doc(2, {
      recoveryData: { recoveryToken: "x".repeat(40), timestamp: { $date: 1453329125286 } },
    }),
    doc(3, { ipAddress: undefined }),
    doc(4, { ipAddress: "" }),
    doc(5, { ipAddress: null, recoveryData: null }),
  ];
  const { status, output, dir, dbPath } = importDocs(jsonLines(docs));
  assert.equal(status, 0, output);
  assert.match(output, /rows read: +5/);
  assert.match(output, /to import: +5 \(2 with IP, 3 without\)/);
  assert.ok(!output.includes("@"), "no email addresses in output");

  // Only the database file is left behind: no temp file, no -wal/-shm.
  assert.deepEqual(readdirSync(dir).sort(), ["sandcats.db", "users.json"]);

  const store = new Store(dbPath);
  const host = store.getHost("host2");
  assert.deepEqual(host, {
    hostname: "host2",
    pubkey: key(2),
    email: "user2@example.test",
    ip: "198.51.100.2",
    lastSeen: NOW,
    blocked: false,
    recoveryToken: null,
    recoveryTime: null,
  });
  assert.equal(store.getHost("host3")?.ip, null);
  assert.equal(store.stats().registered, 5);
  assert.equal(store.stats().txtRecords, 0);
  store.close();
});

test("happy path: JSON array", () => {
  const { status, output, dbPath } = importDocs(JSON.stringify([doc(1), doc(2)], null, 2));
  assert.equal(status, 0, output);
  const store = new Store(dbPath);
  assert.equal(store.stats().registered, 2);
  store.close();
});

test("capitalised hostnames are lowercased and reported", () => {
  const { status, output, dbPath } = importDocs(jsonLines([doc(1, { hostname: "MixedCase" })]));
  assert.equal(status, 0, output);
  assert.match(output, /NOTE: 1 hostname\(s\) contained capital letters/);
  assert.match(output, /mixedcase/);
  const store = new Store(dbPath);
  assert.ok(store.getHost("mixedcase"));
  store.close();
});

const INVALID_DOCS = [
  doc(1),
  doc(2, { hostname: "has.dot" }),
  doc(3, { hostname: "x".repeat(21) }),
  doc(4, { hostname: undefined }),
  doc(5, { publicKeyId: "ABCDEF" + "0".repeat(34) }),
  doc(6, { publicKeyId: "short" }),
  doc(7, { ipAddress: "300.1.2.3" }),
  doc(8, { ipAddress: "2001:db8::1" }),
  doc(9, { emailAddress: "" }),
  doc(10, { emailAddress: undefined }),
];

test("invalid fields are reported together and stop the import", () => {
  const input = jsonLines(INVALID_DOCS) + "this is not json\n";
  const { status, output, dir, dbPath } = importDocs(input);
  assert.equal(status, 1);
  assert.match(output, /PROBLEM: 10 row\(s\) with invalid fields/);
  assert.match(output, /row 2: hostname "has.dot"/);
  assert.match(output, /row 3: hostname "x{21}"/);
  assert.match(output, /row 4: hostname is missing/);
  assert.match(output, /row 5 \(host5\): publicKeyId/);
  assert.match(output, /row 6 \(host6\): publicKeyId/);
  assert.match(output, /row 7 \(host7\): ipAddress "300\.1\.2\.3"/);
  assert.match(output, /row 8 \(host8\): ipAddress/);
  assert.match(output, /row 9 \(host9\): emailAddress is empty/);
  assert.match(output, /row 10 \(host10\): emailAddress is missing/);
  assert.match(output, /row 11: not a JSON object/);
  assert.match(output, /UNRESOLVED/);
  assert.match(output, /NOT WRITTEN/);
  assert.ok(!output.includes("@"), "no email addresses in output");
  assert.ok(!existsSync(dbPath));
  assert.deepEqual(readdirSync(dir), ["users.json"]);
});

test("--on-invalid=skip imports the valid rows", () => {
  const { status, output, dbPath } = importDocs(jsonLines(INVALID_DOCS), { onInvalid: "skip" });
  assert.equal(status, 0, output);
  assert.match(output, /RESOLVED by --on-invalid=skip/);
  assert.match(output, /skipped, invalid fields: +9/);
  const store = new Store(dbPath);
  assert.equal(store.stats().registered, 1);
  assert.ok(store.getHost("host1"));
  store.close();
});

const DUP_HOSTNAME_DOCS = [doc(1), doc(2), doc(3, { hostname: "HOST1" }), doc(4, { hostname: "host2" })];

test("duplicate hostnames stop the import", () => {
  const { status, output, dbPath } = importDocs(jsonLines(DUP_HOSTNAME_DOCS));
  assert.equal(status, 1);
  assert.match(output, /PROBLEM: 2 hostname\(s\) appear in more than one row/);
  assert.match(output, /host1: rows 1, 3/);
  assert.match(output, /host2: rows 2, 4/);
  assert.ok(!existsSync(dbPath));
});

test("--on-duplicate-hostname=keep-first keeps the first row", () => {
  const { status, output, dbPath } = importDocs(jsonLines(DUP_HOSTNAME_DOCS), {
    onDuplicateHostname: "keep-first",
  });
  assert.equal(status, 0, output);
  assert.match(output, /RESOLVED by --on-duplicate-hostname=keep-first/);
  assert.match(output, /skipped, duplicate hostname: +2/);
  const store = new Store(dbPath);
  assert.equal(store.stats().registered, 2);
  assert.equal(store.getHost("host1")?.pubkey, key(1));
  assert.equal(store.getHost("host2")?.pubkey, key(2));
  store.close();
});

const DUP_KEY_DOCS = [
  doc(1),
  doc(2, { publicKeyId: key(1) }),
  doc(3),
  doc(4, { publicKeyId: key(1) }),
  doc(5),
  doc(6, { publicKeyId: key(5) }),
];

test("duplicate keys stop the import", () => {
  const { status, output, dbPath } = importDocs(jsonLines(DUP_KEY_DOCS));
  assert.equal(status, 1);
  assert.match(output, /PROBLEM: 2 key\(s\) own more than one hostname/);
  assert.ok(output.includes(`${key(1)}: host1, host2, host4`));
  assert.ok(output.includes(`${key(5)}: host5, host6`));
  assert.ok(!existsSync(dbPath));
});

test("--on-duplicate-pubkey=keep-first and =skip-all", () => {
  let result = importDocs(jsonLines(DUP_KEY_DOCS), { onDuplicatePubkey: "keep-first" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /RESOLVED by --on-duplicate-pubkey=keep-first/);
  assert.match(result.output, /skipped, duplicate key: +3/);
  let store = new Store(result.dbPath);
  assert.deepEqual(
    ["host1", "host2", "host3", "host4", "host5", "host6"].filter((h) => store.getHost(h)),
    ["host1", "host3", "host5"],
  );
  store.close();

  result = importDocs(jsonLines(DUP_KEY_DOCS), { onDuplicatePubkey: "skip-all" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /RESOLVED by --on-duplicate-pubkey=skip-all/);
  assert.match(result.output, /skipped, duplicate key: +5/);
  store = new Store(result.dbPath);
  assert.equal(store.stats().registered, 1);
  assert.ok(store.getHost("host3"));
  store.close();
});

test("each problem type needs its own resolution", () => {
  const docs = [...DUP_HOSTNAME_DOCS, doc(5, { publicKeyId: key(1) }), doc(6, { ipAddress: "bad" })];
  // Two of three resolved: still refused.
  let result = importDocs(jsonLines(docs), { onInvalid: "skip", onDuplicateHostname: "keep-first" });
  assert.equal(result.status, 1);
  assert.ok(!existsSync(result.dbPath));

  result = importDocs(jsonLines(docs), {
    onInvalid: "skip",
    onDuplicateHostname: "keep-first",
    onDuplicatePubkey: "keep-first",
  });
  assert.equal(result.status, 0, result.output);
  const store = new Store(result.dbPath);
  assert.deepEqual(
    ["host1", "host2", "host5", "host6"].filter((h) => store.getHost(h)),
    ["host1", "host2"],
  );
  store.close();
});

test("refuses to overwrite without --force, replaces with it", () => {
  const first = importDocs(jsonLines([doc(1)]));
  assert.equal(first.status, 0);
  // A stale WAL file next to the old database must not leak into the new one.
  writeFileSync(first.dbPath + "-wal", "garbage");

  const inputPath = join(first.dir, "users2.json");
  writeFileSync(inputPath, jsonLines([doc(7), doc(8)]));
  const lines: string[] = [];
  const args = { input: inputPath, output: first.dbPath, baseDomain: "sandcats.io", force: false };
  assert.equal(runImport(args, (l) => lines.push(l), NOW), 1);
  assert.match(lines.join("\n"), /already exists/);

  assert.equal(runImport({ ...args, force: true }, () => {}, NOW), 0);
  assert.ok(!existsSync(first.dbPath + "-wal"));
  const store = new Store(first.dbPath);
  assert.equal(store.stats().registered, 2);
  assert.equal(store.getHost("host1"), undefined);
  store.close();
});

test("PowerDNS cross-check reports mismatches as warnings", () => {
  const docs = [
    doc(1), // fine
    doc(2), // missing wildcard
    doc(3), // different IP
    doc(4, { ipAddress: null }), // no IP but has records
    doc(5), // no records at all
  ];
  const pdns = [
    "name\ttype\tcontent",
    "sandcats.io\tA\t192.0.2.1",
    "sandcats.io\tNS\tsandcats-ns1.sandstorm.io",
    "host1.sandcats.io\tA\t198.51.100.1",
    "*.host1.sandcats.io\tA\t198.51.100.1",
    "host2.sandcats.io\tA\t198.51.100.2",
    "host3.sandcats.io\tA\t203.0.113.99",
    "*.host3.sandcats.io\tA\t198.51.100.3",
    "host4.sandcats.io\tA\t198.51.100.4",
    "*.host4.sandcats.io\tA\t198.51.100.4",
    "orphan.sandcats.io\tA\t198.51.100.77",
    "*.orphan.sandcats.io\tA\t198.51.100.77",
    "_acme-challenge.host1.sandcats.io\tTXT\tstale",
    "",
  ].join("\n");

  const dir = tempDir();
  writeFileSync(join(dir, "records.tsv"), pdns);
  const result = importDocs(jsonLines(docs), { pdnsRecords: join(dir, "records.tsv") });
  assert.equal(result.status, 0, result.output); // Warnings do not fail the import.
  const out = result.output;
  assert.match(out, /PowerDNS cross-check: 10 A record\(s\) read/);
  assert.match(out, /WARNING: 1 imported host\(s\) with an IP have no A record at <host>\.sandcats\.io:\n  host5\n/);
  assert.match(out, /WARNING: 2 imported host\(s\) with an IP have no A record at \*\.<host>\.sandcats\.io:\n  host2, host5\n/);
  assert.match(out, /WARNING: 1 imported host\(s\) whose PowerDNS A records hold a different or extra address:\n  host3\n/);
  assert.match(out, /WARNING: 1 imported host\(s\) without an IP still have A records in PowerDNS:\n  host4\n/);
  assert.match(out, /WARNING: 1 hostname\(s\) with A records in PowerDNS are not among the imported hosts:\n  orphan\n/);
});

test("PowerDNS cross-check lists at most 20 examples", () => {
  const hosts = Array.from({ length: 25 }, (_, i) => ({
    position: i + 1,
    hostname: `host${i}`,
    pubkey: key(i),
    email: "x@example.test",
    ip: "198.51.100.1",
  }));
  const warnings = crossCheckPdns(hosts, "", "sandcats.io");
  assert.equal(warnings[1], "WARNING: 25 imported host(s) with an IP have no A record at <host>.sandcats.io:");
  assert.match(warnings[2] ?? "", /host19, \.\.\. \(5 more\)$/);
  assert.ok(!(warnings[2] ?? "").includes("host20"));
});

test("26,000 rows import in well under five seconds", () => {
  const docs = Array.from({ length: 26_000 }, (_, i) => doc(i + 1));
  const started = Date.now();
  const { status, output, dbPath } = importDocs(jsonLines(docs));
  const elapsed = Date.now() - started;
  assert.equal(status, 0, output);
  assert.ok(elapsed < 5000, `took ${elapsed} ms`);
  const store = new Store(dbPath);
  assert.equal(store.stats().registered, 26_000);
  store.close();
});

test("runs as a command", () => {
  const dir = tempDir();
  const input = join(dir, "users.json");
  const output = join(dir, "out.db");
  writeFileSync(input, jsonLines([doc(1), doc(2, { hostname: "host1" })]));

  let result = spawnSync(process.execPath, [TOOL, "--input", input, "--output", output], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /PROBLEM: 1 hostname\(s\) appear in more than one row/);
  assert.ok(!existsSync(output));

  result = spawnSync(
    process.execPath,
    [TOOL, "--input", input, "--output", output, "--on-duplicate-hostname=keep-first"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Wrote 1 host\(s\)/);
  assert.ok(existsSync(output));

  result = spawnSync(process.execPath, [TOOL, "--input", input, "--output", output, "--on-invalid=maybe"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--on-invalid must be skip/);
});
