import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { test } from "node:test";

import { makeConfig } from "../src/config.ts";
import { nullLogger } from "../src/log.ts";
import { handlePing, startPingServer } from "../src/ping.ts";
import { Store, TOUCH_INTERVAL_SECONDS } from "../src/store.ts";

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);
const KEY_C = "c".repeat(40);
const SECRET = "0123456789abcdef";

function makeStore() {
  const clock = { now: 1_000_000 };
  const store = new Store(":memory:", () => clock.now);
  store.createHost({ hostname: "benb", pubkey: KEY_A, email: "a@example.com", ip: "127.0.0.2" });
  store.createHost({ hostname: "benb3", pubkey: KEY_B, email: "b@example.com", ip: "127.0.0.1" });
  store.createHost({ hostname: "dropped", pubkey: KEY_C, email: "c@example.com", ip: null });
  return { store, clock };
}

const ping = (text: string | Buffer) => (typeof text === "string" ? Buffer.from(text, "latin1") : text);

test("unknown hostname: reply with the secret", () => {
  const { store } = makeStore();
  assert.deepEqual(handlePing(store, ping(`nobody ${SECRET}`), "1.2.3.4"), Buffer.from(SECRET));
});

test("matching address: no reply, and the host is marked as seen", () => {
  const { store, clock } = makeStore();
  clock.now += TOUCH_INTERVAL_SECONDS;
  assert.equal(handlePing(store, ping(`benb3 ${SECRET}`), "127.0.0.1"), null);
  assert.equal(store.getHost("benb3")?.lastSeen, clock.now);
});

test("hostname is compared in lowercase", () => {
  const { store } = makeStore();
  assert.equal(handlePing(store, ping(`BenB3 ${SECRET}`), "127.0.0.1"), null);
});

test("address mismatch: reply, and the host is not marked as seen", () => {
  const { store, clock } = makeStore();
  clock.now += TOUCH_INTERVAL_SECONDS * 2;
  assert.deepEqual(handlePing(store, ping(`benb ${SECRET}`), "127.0.0.1"), Buffer.from(SECRET));
  assert.equal(store.getHost("benb")?.lastSeen, 1_000_000);
});

test("host with no IP (dropped for inactivity): reply, so the client calls /update", () => {
  const { store, clock } = makeStore();
  clock.now += TOUCH_INTERVAL_SECONDS * 2;
  assert.deepEqual(handlePing(store, ping(`dropped ${SECRET}`), "1.2.3.4"), Buffer.from(SECRET));
  assert.equal(store.getHost("dropped")?.lastSeen, 1_000_000);
});

test("blocked host: no reply, not marked as seen, whatever the address", () => {
  const { store, clock } = makeStore();
  store.setBlocked("benb", true);
  store.setBlocked("benb3", true);
  clock.now += TOUCH_INTERVAL_SECONDS * 2;
  assert.equal(handlePing(store, ping(`benb ${SECRET}`), "127.0.0.1"), null);
  assert.equal(handlePing(store, ping(`benb3 ${SECRET}`), "127.0.0.1"), null);
  assert.equal(store.getHost("benb3")?.lastSeen, 1_000_000);
});

test("malformed pings are ignored", () => {
  const { store } = makeStore();
  for (const message of [
    "",
    "benb",
    "benb ",
    `benb${SECRET}`,
    `benb ${SECRET.slice(1)}`,
    `benb ${SECRET}x`,
    `benb  ${SECRET}`, // two spaces: the "secret" is empty
    " ",
  ]) {
    assert.equal(handlePing(store, ping(message), "1.2.3.4"), null, JSON.stringify(message));
  }
  assert.equal(handlePing(store, Buffer.from([0xff, 0x00, 0x20, 0x01]), "1.2.3.4"), null);
});

test("extra fields after the secret are ignored, as in legacy", () => {
  const { store } = makeStore();
  assert.deepEqual(handlePing(store, ping(`nobody ${SECRET} extra`), "1.2.3.4"), Buffer.from(SECRET));
});

test("the reply is the secret's bytes, never longer than the request", () => {
  const { store } = makeStore();
  const secret = Buffer.from([0x80, 0x81, 0xfe, 0xff, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c]);
  const message = Buffer.concat([Buffer.from("x "), secret]);
  const reply = handlePing(store, message, "1.2.3.4");
  assert.deepEqual(reply, secret);
  assert.ok(reply!.length < message.length);
  // Empty hostname: still answered, still smaller.
  const bare = Buffer.from(` ${SECRET}`);
  assert.deepEqual(handlePing(store, bare, "1.2.3.4"), Buffer.from(SECRET));
});

/** Send one datagram from `localAddress` and return the reply, or null after `waitMs`. */
function sendPing(port: number, localAddress: string, message: string, waitMs = 300): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const client = createSocket("udp4");
    const timer = setTimeout(() => {
      client.close();
      resolve(null);
    }, waitMs);
    client.on("message", (data) => {
      clearTimeout(timer);
      client.close();
      resolve(data.toString("latin1"));
    });
    client.on("error", reject);
    client.bind(0, localAddress, () => client.send(message, port, "127.0.0.1"));
  });
}

test("UDP protocol over a real socket (legacy test_udp_protocol)", async () => {
  const { store, clock } = makeStore();
  const config = makeConfig({
    baseDomain: "sandcats.io",
    nameservers: ["ns1.example"],
    soaMailbox: "hostmaster.sandcats.io",
    apexIp: "127.0.0.1",
    dbPath: ":memory:",
    tlsCertPath: "unused",
    tlsKeyPath: "unused",
    emailFrom: "support@example.com",
    bindAddress: "127.0.0.1",
    pingPort: 0,
  });
  const server = await startPingServer(store, config, nullLogger);
  try {
    assert.ok(server.port > 0);

    // benb is registered at 127.0.0.2, so a ping from 127.0.0.1 is answered.
    assert.equal(await sendPing(server.port, "127.0.0.1", "benb 0123456789abcdef"), "0123456789abcdef");

    // benb3 is registered at 127.0.0.1: no answer, and last_seen is refreshed.
    clock.now += TOUCH_INTERVAL_SECONDS;
    assert.equal(await sendPing(server.port, "127.0.0.1", "benb3 abcdef0123456789"), null);
    assert.equal(store.getHost("benb3")?.lastSeen, clock.now);

    // From benb's own address: silence.
    assert.equal(await sendPing(server.port, "127.0.0.2", "benb fedcba9876543210"), null);

    // Garbage does not upset the server; it still answers afterwards.
    assert.equal(await sendPing(server.port, "127.0.0.1", "garbage"), null);
    assert.equal(await sendPing(server.port, "127.0.0.1", "nobody aaaaaaaaaaaaaaaa", 1000), "aaaaaaaaaaaaaaaa");
  } finally {
    await server.close();
  }
});

test("a database failure drops the packet without killing the listener", async () => {
  const { store } = makeStore();
  const config = makeConfig({
    baseDomain: "sandcats.io",
    nameservers: ["ns1.example"],
    soaMailbox: "hostmaster.sandcats.io",
    apexIp: "127.0.0.1",
    dbPath: ":memory:",
    tlsCertPath: "unused",
    tlsKeyPath: "unused",
    emailFrom: "support@example.com",
    bindAddress: "127.0.0.1",
    pingPort: 0,
  });
  const errors: string[] = [];
  const log = { info: () => {}, error: (event: string) => errors.push(event) };
  const server = await startPingServer(store, config, log);
  try {
    const original = store.getHost.bind(store);
    store.getHost = () => {
      throw new Error("database is locked");
    };
    assert.equal(await sendPing(server.port, "127.0.0.1", `nobody ${SECRET}`), null);
    assert.deepEqual(errors, ["ping.error"]);
    store.getHost = original;
    assert.equal(await sendPing(server.port, "127.0.0.1", `nobody ${SECRET}`, 1000), SECRET);
  } finally {
    await server.close();
  }
});
