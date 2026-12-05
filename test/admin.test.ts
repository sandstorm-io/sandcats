import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../src/store.ts";
import { runAdmin } from "../tools/admin.ts";

const TOOL = new URL("../tools/admin.ts", import.meta.url).pathname;
const DAY = 24 * 60 * 60;
const T0 = 1_800_000_000;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function key(n: number): string {
  return n.toString(16).padStart(40, "0");
}

/**
 * A temp database with a few hosts, plus a second Store on the same file standing in for the
 * running server. `admin(...)` runs the tool in-process with the shared clock.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sandcats-admin-test-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "sandcats.db");
  const clock = { now: T0 };
  const server = new Store(dbPath, () => clock.now);
  server.createHost({ hostname: "alice", pubkey: key(1), email: "alice@example.test", ip: "192.0.2.1" });
  server.createHost({ hostname: "bob", pubkey: key(2), email: "Shared@Example.test", ip: "192.0.2.2" });
  server.createHost({ hostname: "carol", pubkey: key(3), email: "shared@example.test", ip: null });
  server.addTxt("alice", "challenge-1");
  server.addTxt("alice", "challenge-2");

  function admin(...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const status = runAdmin(
      ["--db", dbPath, ...argv],
      {},
      { out: (line) => out.push(line), err: (line) => err.push(line) },
      () => clock.now,
    );
    return { status, out: out.join("\n"), err: err.join("\n") };
  }
  return { dir, dbPath, clock, server, admin };
}

function adminLogRows(store: Store) {
  return store.getAdminLog(100).reverse();
}

test("show prints every field and never the recovery token", () => {
  const { server, clock, admin } = setup();
  server.setRecoveryToken("alice", "SECRETTOKEN".padEnd(40, "x"));
  clock.now += 3 * DAY + 600;

  const r = admin("show", "Alice");
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /^hostname: +alice$/m);
  assert.match(r.out, new RegExp(`^pubkey: +${key(1)}$`, "m"));
  assert.match(r.out, /^email: +alice@example\.test$/m);
  assert.match(r.out, /^ip: +192\.0\.2\.1$/m);
  assert.match(r.out, /^blocked: +no$/m);
  assert.match(r.out, /^last seen: +2027-01-15T08:00:00Z \(3 days ago\)$/m);
  assert.match(r.out, /IP is dropped at 2027-04-15T08:00:00Z unless seen again \(90-day idle limit\)/);
  assert.match(r.out, /^recovery: +token pending, issued 2027-01-15T08:00:00Z \(3 days ago/m);
  assert.match(r.out, /"challenge-1" \(created /);
  assert.match(r.out, /"challenge-2" \(created /);
  assert.ok(!r.out.includes("SECRETTOKEN"));

  const c = admin("show", "carol");
  assert.match(c.out, /^ip: +\(none\)$/m);
  assert.match(c.out, /^txt: +\(none\)$/m);
  assert.match(c.out, /^recovery: +none pending$/m);
});

test("show --json", () => {
  const { server, admin } = setup();
  server.setRecoveryToken("alice", "SECRETTOKEN".padEnd(40, "x"));
  admin("set-email", "alice", "new@example.test", "--note", "ticket 1");
  const r = admin("--json", "show", "alice");
  assert.equal(r.status, 0, r.err);
  assert.ok(!r.out.includes("SECRETTOKEN"));
  const data = JSON.parse(r.out);
  assert.equal(data.hostname, "alice");
  assert.equal(data.pubkey, key(1));
  assert.equal(data.email, "new@example.test");
  assert.equal(data.ip, "192.0.2.1");
  assert.equal(data.blocked, false);
  assert.equal(data.lastSeen, T0);
  assert.equal(data.recoveryPending, true);
  assert.equal(data.recoveryTime, T0);
  assert.deepEqual(
    data.txt.map((t: { value: string }) => t.value),
    ["challenge-1", "challenge-2"],
  );
  assert.equal(data.adminLog.length, 1);
  assert.equal(data.adminLog[0].command, "set-email");
  assert.equal(data.recoveryToken, undefined);
});

test("not-found and invalid input are errors that change nothing", () => {
  const { admin, server } = setup();
  for (const argv of [
    ["show", "nobody"],
    ["set-email", "nobody", "x@example.test"],
    ["clear-ip", "nobody"],
    ["block", "nobody"],
    ["unblock", "nobody"],
    ["delete", "nobody", "--yes"],
  ]) {
    const r = admin(...argv);
    assert.equal(r.status, 1, argv.join(" "));
    assert.match(r.err, /error: no registration for hostname "nobody"/);
  }

  let r = admin("show", "bad.name");
  assert.equal(r.status, 1);
  assert.match(r.err, /invalid hostname/);
  r = admin("set-email", "alice", "not-an-email");
  assert.equal(r.status, 1);
  assert.match(r.err, /invalid email address/);
  r = admin("find", "--ip", "1.2.3");
  assert.equal(r.status, 1);
  assert.match(r.err, /invalid IPv4 address/);
  r = admin("find", "--pubkey", "abc");
  assert.equal(r.status, 1);
  assert.match(r.err, /invalid pubkey/);

  assert.equal(server.getHost("alice")?.email, "alice@example.test");
  assert.deepEqual(adminLogRows(server), []);
});

test("usage errors exit 2", () => {
  const { admin } = setup();
  assert.equal(admin("frobnicate").status, 2);
  assert.equal(admin("show").status, 2);
  assert.equal(admin("show", "alice", "bob").status, 2);
  assert.equal(admin("find").status, 2);
  assert.equal(admin("find", "--ip", "192.0.2.1", "--email", "a@b").status, 2);
  assert.equal(admin("show", "alice", "--yes").status, 2);
  assert.equal(admin("--bogus").status, 2);
  const help = admin("--help");
  assert.equal(help.status, 0);
  assert.match(help.out, /Usage:/);
  assert.match(help.out, /Examples:/);
});

test("find by email, ip and pubkey", () => {
  const { admin, server } = setup();
  server.setBlocked("carol", true);

  let r = admin("find", "--email", "SHARED@example.test");
  assert.equal(r.status, 0, r.err);
  assert.equal(
    r.out,
    "bob\t192.0.2.2\t2027-01-15T08:00:00Z\tblocked=no\ncarol\t(none)\t2027-01-15T08:00:00Z\tblocked=yes",
  );

  r = admin("find", "--ip", "192.0.2.1");
  assert.equal(r.out, "alice\t192.0.2.1\t2027-01-15T08:00:00Z\tblocked=no");

  // Upper case and colon-separated fingerprints are accepted.
  const colons = key(2).toUpperCase().match(/../g)!.join(":");
  r = admin("find", "--pubkey", colons);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /^bob\t/);

  r = admin("find", "--ip", "203.0.113.1");
  assert.equal(r.status, 0);
  assert.equal(r.out, "");
  assert.match(r.err, /no matching registrations/);

  r = admin("--json", "find", "--email", "shared@example.test");
  const rows = JSON.parse(r.out);
  assert.deepEqual(
    rows.map((h: { hostname: string; blocked: boolean; ip: string | null }) => [h.hostname, h.ip, h.blocked]),
    [
      ["bob", "192.0.2.2", false],
      ["carol", null, true],
    ],
  );
  assert.deepEqual(JSON.parse(admin("--json", "find", "--ip", "203.0.113.1").out), []);
});

test("set-email changes the address, logs old and new, and the server sees it at once", () => {
  const { admin, server, clock } = setup();
  clock.now += 100;
  const r = admin("set-email", "alice", "new@example.test", "--note", "request 42");
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "alice: email changed from alice@example.test to new@example.test");
  assert.equal(server.getHost("alice")?.email, "new@example.test");
  assert.deepEqual(adminLogRows(server), [
    {
      time: T0 + 100,
      command: "set-email",
      hostname: "alice",
      detail: "email: alice@example.test -> new@example.test; note: request 42",
    },
  ]);

  // Setting the same address again changes and logs nothing.
  const again = admin("set-email", "alice", "new@example.test");
  assert.equal(again.status, 0);
  assert.match(again.out, /nothing changed/);
  assert.equal(adminLogRows(server).length, 1);
});

test("clear-ip removes IP and TXT, warns, and logs", () => {
  const { admin, server } = setup();
  const r = admin("clear-ip", "alice");
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "alice: IP 192.0.2.1 removed, 2 TXT records deleted");
  assert.match(r.err, /warning: .*publish its address again within a minute.*block alice/);
  assert.equal(server.getHost("alice")?.ip, null);
  assert.equal(server.getHost("alice")?.blocked, false);
  assert.deepEqual(server.getTxt("alice"), []);
  assert.equal(adminLogRows(server)[0]?.detail, "ip: 192.0.2.1 -> (none); txt records deleted: 2");

  const again = admin("--json", "clear-ip", "alice");
  assert.equal(again.status, 0);
  assert.equal(JSON.parse(again.out).changed, false);
  assert.equal(adminLogRows(server).length, 1);
});

test("block clears and blocks; unblock does not restore the IP", () => {
  const { admin, server } = setup();
  let r = admin("block", "alice", "--note", "abuse report");
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "alice: blocked; IP 192.0.2.1 removed, 2 TXT records deleted");
  assert.equal(r.err, "");
  let host = server.getHost("alice");
  assert.equal(host?.blocked, true);
  assert.equal(host?.ip, null);
  assert.deepEqual(server.getTxt("alice"), []);
  assert.equal(
    adminLogRows(server)[0]?.detail,
    "blocked: no -> yes; ip: 192.0.2.1 -> (none); txt records deleted: 2; note: abuse report",
  );

  r = admin("block", "alice");
  assert.match(r.out, /already blocked/);
  assert.equal(adminLogRows(server).length, 1);

  r = admin("show", "alice");
  assert.match(r.out, /^blocked: +yes$/m);

  r = admin("unblock", "alice");
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /alice: unblocked/);
  host = server.getHost("alice");
  assert.equal(host?.blocked, false);
  assert.equal(host?.ip, null);
  assert.equal(adminLogRows(server)[1]?.detail, "blocked: yes -> no");

  r = admin("unblock", "alice");
  assert.match(r.out, /not blocked; nothing changed/);
  assert.equal(adminLogRows(server).length, 2);
});

test("delete needs --yes", () => {
  const { admin, server } = setup();
  let r = admin("delete", "alice");
  assert.equal(r.status, 1);
  assert.match(r.out, /would delete registration alice: pubkey=0+1 email=alice@example\.test ip=192\.0\.2\.1 .*txt_records=2/);
  assert.match(r.err, /re-run with --yes/);
  assert.ok(server.getHost("alice"));
  assert.deepEqual(adminLogRows(server), []);

  r = admin("delete", "alice", "--yes", "--note", "owner request");
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, "alice: registration deleted; the name is free");
  assert.equal(server.getHost("alice"), undefined);
  assert.deepEqual(server.getTxt("alice"), []);
  const log = adminLogRows(server);
  assert.equal(log.length, 1);
  assert.equal(log[0]?.command, "delete");
  assert.match(log[0]?.detail ?? "", /^deleted: pubkey=0+1 email=alice@example\.test ip=192\.0\.2\.1 .*; note: owner request$/);

  // The name and key can be registered again.
  server.createHost({ hostname: "alice", pubkey: key(1), email: "x@example.test", ip: null });
});

test("stats and log, text and JSON", () => {
  const { admin, clock } = setup();
  clock.now += 2 * DAY;
  admin("block", "bob");
  admin("set-email", "carol", "carol@example.test");

  let r = admin("stats");
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /^registered: +3$/m);
  assert.match(r.out, /^live: +1 /m);
  assert.match(r.out, /^dropped: +2 /m);
  assert.match(r.out, /^blocked: +1$/m);
  assert.match(r.out, /^seen last day: +0$/m);
  assert.match(r.out, /^txt records: +2$/m);
  assert.deepEqual(JSON.parse(admin("--json", "stats").out), {
    registered: 3,
    live: 1,
    dropped: 2,
    blocked: 1,
    seenLastDay: 0,
    txtRecords: 2,
  });

  r = admin("log");
  const lines = r.out.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^2027-01-17T08:00:00Z\tset-email\tcarol\temail: /);
  assert.match(lines[1]!, /^2027-01-17T08:00:00Z\tblock\tbob\tblocked: no -> yes/);
  assert.equal(admin("log", "--limit", "1").out.split("\n").length, 1);
  assert.equal(admin("log", "--limit", "0").status, 1);

  const entries = JSON.parse(admin("--json", "log").out);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].command, "set-email");
  assert.equal(entries[0].hostname, "carol");
});

test("database location: --db, SANDCATS_DB, config file; a missing file is not created", () => {
  const { dir, dbPath } = setup();
  const run = (argv: string[], env: Record<string, string>) => {
    const out: string[] = [];
    const err: string[] = [];
    const status = runAdmin(argv, env, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { status, out: out.join("\n"), err: err.join("\n") };
  };

  assert.equal(run(["stats"], { SANDCATS_DB: dbPath }).status, 0);

  const configPath = join(dir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      baseDomain: "sandcats.test",
      nameservers: ["ns1.example.test"],
      soaMailbox: "hostmaster.sandcats.test",
      apexIp: "192.0.2.100",
      dbPath,
      tlsCertPath: "/nonexistent",
      tlsKeyPath: "/nonexistent",
      emailFrom: "support@example.test",
      idleDays: 30,
    }),
  );
  let r = run(["show", "alice"], { SANDCATS_CONFIG: configPath });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /30-day idle limit/);
  r = run(["--config", configPath, "stats"], {});
  assert.equal(r.status, 0, r.err);

  const missing = join(dir, "missing.db");
  r = run(["--db", missing, "stats"], {});
  assert.equal(r.status, 1);
  assert.match(r.err, /does not exist/);
  assert.ok(!existsSync(missing));

  r = run(["--config", join(dir, "nope.json"), "stats"], {});
  assert.equal(r.status, 1);
  assert.match(r.err, /config file .* not found/);
});

test("runs as a command against a database another process has open", () => {
  const { dbPath, server } = setup();

  let result = spawnSync(process.execPath, [TOOL, "--db", dbPath, "block", "bob", "--note", "test"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "bob: blocked; IP 192.0.2.2 removed, 0 TXT records deleted\n");
  // The "server" Store, open throughout, sees the change without reopening.
  assert.equal(server.getHost("bob")?.blocked, true);
  assert.equal(server.getHost("bob")?.ip, null);

  result = spawnSync(process.execPath, [TOOL, "--json", "show", "bob"], {
    encoding: "utf8",
    env: { ...process.env, SANDCATS_DB: dbPath },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).blocked, true);

  result = spawnSync(process.execPath, [TOOL, "--db", dbPath, "delete", "bob"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.ok(server.getHost("bob"));
});
