import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { makeConfig, type Config } from "../src/config.ts";
import {
  FIRST_SWEEP_DELAY_MS,
  SWEEP_INTERVAL_MS,
  runExpirySweep,
  runExpirySweepSafely,
  startExpiryTimer,
} from "../src/expiry.ts";
import type { Logger } from "../src/log.ts";
import { Store } from "../src/store.ts";

const DAY = 24 * 60 * 60;

function makeTestConfig(): Config {
  return makeConfig({
    baseDomain: "sandcats.test",
    nameservers: ["ns1.example.test"],
    soaMailbox: "hostmaster.sandcats.test",
    apexIp: "192.0.2.1",
    dbPath: ":memory:",
    tlsCertPath: "/nonexistent/cert.pem",
    tlsKeyPath: "/nonexistent/key.pem",
    emailFrom: "support@example.test",
  });
}

function recordingLogger() {
  const lines: string[] = [];
  const logger: Logger = {
    info: (event, fields) => lines.push(`info ${event} ${JSON.stringify(fields ?? {})}`),
    error: (event, fields) => lines.push(`error ${event} ${String(fields?.error)}`),
  };
  return { logger, lines };
}

function key(n: number): string {
  return n.toString(16).padStart(40, "0");
}

test("hosts idle longer than idleDays lose their IP and TXT records; others are kept", () => {
  const config = makeTestConfig();
  assert.equal(config.idleDays, 90);
  const clock = { now: 1_000_000_000 };
  const store = new Store(":memory:", () => clock.now);

  // Create each host at a time such that, at the sweep time, its age is as named.
  const sweepTime = clock.now + 200 * DAY;
  const ages: Record<string, number> = {
    fresh: 0,
    under: 90 * DAY - 1,
    exactly: 90 * DAY,
    over: 90 * DAY + 1,
    ancient: 150 * DAY,
  };
  let n = 0;
  for (const [hostname, age] of Object.entries(ages)) {
    clock.now = sweepTime - age;
    store.createHost({ hostname, pubkey: key(++n), email: "x@example.test", ip: "192.0.2.10" });
    store.addTxt(hostname, `challenge-${hostname}`);
  }
  // A host that already has no IP is not reported again.
  clock.now = sweepTime - 300 * DAY;
  store.createHost({ hostname: "gone", pubkey: key(++n), email: "x@example.test", ip: null });

  clock.now = sweepTime;
  const { logger, lines } = recordingLogger();
  const result = runExpirySweep(store, config, logger);

  assert.deepEqual(result.droppedHosts.sort(), ["ancient", "over"]);
  for (const hostname of ["ancient", "over"]) {
    assert.equal(store.getHost(hostname)?.ip, null);
    assert.deepEqual(store.getTxt(hostname), []);
    // The registration itself is kept.
    assert.equal(store.getHost(hostname)?.email, "x@example.test");
  }
  for (const hostname of ["fresh", "under", "exactly"]) {
    assert.equal(store.getHost(hostname)?.ip, "192.0.2.10");
  }

  // TXT records: all of these are older than 24 hours except "fresh"'s, but the dropped
  // hosts' records were already removed along with their IP.
  assert.deepEqual(store.getTxt("fresh"), ["challenge-fresh"]);
  assert.deepEqual(store.getTxt("under"), []);
  assert.equal(result.deletedTxt, 2); // under, exactly

  assert.equal(lines.filter((line) => line.startsWith("info expiry.dropped")).length, 2);
  const summary = lines.find((line) => line.startsWith("info expiry.sweep"));
  assert.ok(summary);
  assert.match(summary, /"droppedHosts":2/);
  assert.match(summary, /"deletedTxt":2/);
  // Log lines name the host, never the email address.
  assert.ok(!lines.some((line) => line.includes("@")));
});

test("TXT records are deleted after 24 hours", () => {
  const config = makeTestConfig();
  const clock = { now: 1_000_000_000 };
  const store = new Store(":memory:", () => clock.now);
  store.createHost({ hostname: "alice", pubkey: key(1), email: "a@example.test", ip: "192.0.2.10" });

  store.addTxt("alice", "old");
  clock.now += 3600;
  store.addTxt("alice", "newer");

  clock.now += DAY - 3600; // "old" is now exactly 24h old, "newer" 23h.
  assert.equal(runExpirySweep(store, config, recordingLogger().logger).deletedTxt, 0);
  assert.deepEqual(store.getTxt("alice"), ["old", "newer"]);

  clock.now += 1;
  assert.equal(runExpirySweep(store, config, recordingLogger().logger).deletedTxt, 1);
  assert.deepEqual(store.getTxt("alice"), ["newer"]);
});

test("a dropped host comes back when it updates its IP", () => {
  const config = makeTestConfig();
  const clock = { now: 1_000_000_000 };
  const store = new Store(":memory:", () => clock.now);
  store.createHost({ hostname: "alice", pubkey: key(1), email: "a@example.test", ip: "192.0.2.10" });
  clock.now += 91 * DAY;
  runExpirySweep(store, config, recordingLogger().logger);
  assert.equal(store.getHost("alice")?.ip, null);

  store.setIp("alice", "192.0.2.11");
  assert.deepEqual(runExpirySweep(store, config, recordingLogger().logger).droppedHosts, []);
  assert.equal(store.getHost("alice")?.ip, "192.0.2.11");
});

/** A Store stand-in whose first sweep throws. */
function flakyStore(): { store: Store; calls: () => number } {
  let calls = 0;
  const fake = {
    expireIdleHosts(): string[] {
      calls++;
      if (calls === 1) throw new Error("database is locked");
      return [];
    },
    expireTxt(): number {
      return 0;
    },
  };
  return { store: fake as unknown as Store, calls: () => calls };
}

test("a sweep that throws is logged and does not throw", () => {
  const { store } = flakyStore();
  const { logger, lines } = recordingLogger();
  assert.equal(runExpirySweepSafely(store, makeTestConfig(), logger), false);
  assert.equal(runExpirySweepSafely(store, makeTestConfig(), logger), true);
  assert.match(lines[0] ?? "", /^error expiry\.failed .*database is locked/);
  assert.match(lines[1] ?? "", /^info expiry\.sweep/);
});

test("the timer sweeps after startup and then hourly, surviving a failed sweep", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { store, calls } = flakyStore();
  const { logger, lines } = recordingLogger();
  const timer = startExpiryTimer(store, makeTestConfig(), logger);

  assert.equal(calls(), 0);
  t.mock.timers.tick(FIRST_SWEEP_DELAY_MS);
  assert.equal(calls(), 1); // This one threw.
  assert.ok(lines.some((line) => line.startsWith("error expiry.failed")));

  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  assert.equal(calls(), 2);
  t.mock.timers.tick(SWEEP_INTERVAL_MS);
  assert.equal(calls(), 3);

  timer.stop();
  t.mock.timers.tick(SWEEP_INTERVAL_MS * 5);
  assert.equal(calls(), 3);
});

test("stop() before the first sweep cancels it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { store, calls } = flakyStore();
  const timer = startExpiryTimer(store, makeTestConfig(), recordingLogger().logger);
  timer.stop();
  t.mock.timers.tick(SWEEP_INTERVAL_MS * 2);
  assert.equal(calls(), 0);
});

test("the real timer does not keep the process alive", () => {
  // A child process starts the timer and never stops it. If the timer were not unref'd, the
  // child would wait for the first sweep (30 seconds) instead of exiting at once.
  const script = `
    import { startExpiryTimer } from ${JSON.stringify(new URL("../src/expiry.ts", import.meta.url).href)};
    import { makeConfig } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    import { nullLogger } from ${JSON.stringify(new URL("../src/log.ts", import.meta.url).href)};
    const config = makeConfig(${JSON.stringify(makeTestConfig())});
    startExpiryTimer(new Store(":memory:"), config, nullLogger);
  `;
  const started = Date.now();
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Date.now() - started < 10_000);
});
