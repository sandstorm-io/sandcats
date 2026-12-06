import assert from "node:assert/strict";
import { test } from "node:test";

import { Store, TOUCH_INTERVAL_SECONDS } from "../src/store.ts";

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);

function makeStore() {
  const clock = { now: 1_000_000 };
  const store = new Store(":memory:", () => clock.now);
  return { store, clock };
}

test("create, look up, and reject duplicates", () => {
  const { store } = makeStore();
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });

  const host = store.getHost("alice");
  assert.equal(host?.ip, "1.2.3.4");
  assert.equal(host?.lastSeen, 1_000_000);
  assert.equal(host?.blocked, false);
  assert.equal(store.getHostByPubkey(KEY_A)?.hostname, "alice");
  assert.equal(store.getHost("bob"), undefined);

  assert.throws(() =>
    store.createHost({ hostname: "alice", pubkey: KEY_B, email: "b@example.com", ip: null }),
  );
  assert.throws(() =>
    store.createHost({ hostname: "bob", pubkey: KEY_A, email: "b@example.com", ip: null }),
  );
});

test("touch only writes when the stored time is stale", () => {
  const { store, clock } = makeStore();
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });

  clock.now += TOUCH_INTERVAL_SECONDS - 1;
  store.touch("alice");
  assert.equal(store.getHost("alice")?.lastSeen, 1_000_000);

  clock.now += 1;
  store.touch("alice");
  assert.equal(store.getHost("alice")?.lastSeen, 1_000_000 + TOUCH_INTERVAL_SECONDS);
});

test("idle hosts lose their IP and TXT records but keep their registration", () => {
  const { store, clock } = makeStore();
  store.createHost({ hostname: "idle", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });
  store.createHost({ hostname: "busy", pubkey: KEY_B, email: "b@example.com", ip: "5.6.7.8" });
  store.addTxt("idle", "challenge");

  clock.now += 90 * 86400;
  store.setIp("busy", "5.6.7.9");
  clock.now += 1;

  assert.deepEqual(store.expireIdleHosts(90 * 86400), ["idle"]);
  assert.equal(store.getHost("idle")?.ip, null);
  assert.equal(store.getHost("idle")?.pubkey, KEY_A);
  assert.deepEqual(store.getTxt("idle"), []);
  assert.equal(store.getHost("busy")?.ip, "5.6.7.9");
  assert.deepEqual(store.expireIdleHosts(90 * 86400), []);
});

test("TXT records accumulate, clear, and expire", () => {
  const { store, clock } = makeStore();
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });
  store.addTxt("alice", "one");
  store.addTxt("alice", "two");
  assert.deepEqual(store.getTxt("alice"), ["one", "two"]);

  clock.now += 86400 + 1;
  store.addTxt("alice", "three");
  assert.equal(store.expireTxt(86400), 2);
  assert.deepEqual(store.getTxt("alice"), ["three"]);

  store.clearTxt("alice");
  assert.deepEqual(store.getTxt("alice"), []);
});

test("retired TXT records stay published for the grace period only", () => {
  const { store, clock } = makeStore();
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });
  store.addTxt("alice", "one");
  store.addTxt("alice", "two");
  store.retireTxt("alice", 120);
  assert.deepEqual(store.getTxt("alice"), ["one", "two"]);

  // A record added after the clear is not affected by it.
  clock.now += 60;
  store.addTxt("alice", "three");
  assert.deepEqual(store.getTxt("alice"), ["one", "two", "three"]);

  clock.now += 60;
  assert.deepEqual(store.getTxt("alice"), ["three"]);
  assert.equal(store.expireTxt(86400), 2);
  assert.deepEqual(store.getTxt("alice"), ["three"]);

  // Adding again tidies up lapsed records for that host.
  store.retireTxt("alice", 120);
  clock.now += 121;
  store.addTxt("alice", "four");
  assert.equal(store.stats().txtRecords, 1);
});

test("a database without the remove_at column is upgraded", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = mkdtempSync(tmpdir() + "/sandcats-store-") + "/old.db";
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE acme_txt (hostname TEXT NOT NULL, value TEXT NOT NULL, created INTEGER NOT NULL) STRICT`);
  old.close();
  const store = new Store(path);
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: null });
  store.addTxt("alice", "one");
  store.retireTxt("alice", 120);
  assert.deepEqual(store.getTxt("alice"), ["one"]);
  store.close();
});

test("recovery replaces the key and clears the token", () => {
  const { store } = makeStore();
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "a@example.com", ip: "1.2.3.4" });
  store.setRecoveryToken("alice", "t".repeat(40));
  assert.equal(store.getHost("alice")?.recoveryTime, 1_000_000);

  store.completeRecovery("alice", KEY_B);
  const host = store.getHost("alice");
  assert.equal(host?.pubkey, KEY_B);
  assert.equal(host?.recoveryToken, null);
  assert.equal(host?.recoveryTime, null);
});

test("admin operations and stats", () => {
  const { store } = makeStore();
  store.createHost({ hostname: "alice", pubkey: KEY_A, email: "A@example.com", ip: "1.2.3.4" });
  store.createHost({ hostname: "bob", pubkey: KEY_B, email: "b@example.com", ip: "1.2.3.4" });
  store.addTxt("bob", "x");

  assert.deepEqual(
    store.findHosts({ ip: "1.2.3.4" }).map((h) => h.hostname),
    ["alice", "bob"],
  );
  assert.equal(store.findHosts({ email: "a@EXAMPLE.com" })[0]?.hostname, "alice");

  store.setEmail("alice", "new@example.com");
  store.setBlocked("alice", true);
  store.clearIp("bob");
  assert.equal(store.getHost("alice")?.email, "new@example.com");
  assert.equal(store.getHost("alice")?.blocked, true);
  assert.equal(store.getHost("bob")?.ip, null);
  assert.deepEqual(store.getTxt("bob"), []);

  assert.deepEqual(store.stats(), {
    registered: 2,
    live: 0,
    dropped: 1,
    blocked: 1,
    seenLastDay: 2,
    txtRecords: 0,
  });

  store.addTxt("bob", "y");
  store.deleteHost("bob");
  assert.equal(store.getHost("bob"), undefined);
  assert.equal(store.stats().txtRecords, 0);

  store.logAdmin("delete", "bob", "removed");
  assert.equal(store.getAdminLog()[0]?.command, "delete");
});
