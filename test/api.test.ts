// End-to-end tests of the HTTPS API and the plain HTTP listener over real sockets, plus a few
// tests that call the request handler directly.
//
// The scenarios under "legacy integration tests" are ported from
// legacy/sandcats/integration_tests.py, in the same order and with the same names. Where the
// legacy tests used a second network interface to appear from a different address, these
// connect from 127.0.0.2 instead (any 127/8 address is local on Linux).
//
// Certificates are generated at test time with the openssl CLI. Email goes to a fake mailer.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { after, before, describe, test } from "node:test";

import {
  makeRequestHandler,
  startApiServers,
  type ApiDeps,
  type ApiRequest,
  type ApiServers,
} from "../src/api.ts";
import { makeConfig, type Config } from "../src/config.ts";
import type { Mail, Mailer } from "../src/email.ts";
import type { Logger } from "../src/log.ts";
import { Store, TOUCH_INTERVAL_SECONDS } from "../src/store.ts";

// --- Fixtures ------------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "sandcats-api-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function openssl(...args: string[]): void {
  execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
}

interface Cert {
  keyPath: string;
  certPath: string;
  key: Buffer;
  cert: Buffer;
  /** SHA-1 fingerprint as the server should see it. */
  pubkey: string;
}

/** A self-signed certificate. `extra` are additional `openssl req` arguments. */
function makeCert(name: string, extra: string[] = [], keyType = "ec"): Cert {
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.crt`);
  const newkey = keyType === "rsa" ? ["-newkey", "rsa:2048"] : ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];
  openssl("req", "-x509", ...newkey, "-nodes", "-subj", `/CN=${name}`, "-keyout", keyPath, "-out", certPath, ...extra);
  const cert = readFileSync(certPath);
  return {
    keyPath,
    certPath,
    key: readFileSync(keyPath),
    cert,
    pubkey: new X509Certificate(cert).fingerprint.replace(/:/g, "").toLowerCase(),
  };
}

// The server's own certificate, and a second one to test reloading.
const serverCert = makeCert("server", ["-days", "1"]);
const otherServerCert = makeCert("server-renewed", ["-days", "1"]);
// Client keys 1-5 as in the legacy tests. Key 1 is RSA, like the installer makes.
const keys: Record<number, Cert> = {
  1: makeCert("client-1", ["-days", "3650"], "rsa"),
  2: makeCert("client-2", ["-days", "3650"]),
  3: makeCert("client-3", ["-days", "3650"]),
  4: makeCert("client-4", ["-days", "3650"]),
  5: makeCert("client-5", ["-days", "3650"]),
};
// Valid 2015-2025: what a Sandstorm server installed in 2015 presents today.
const expiredCert = makeCert("client-expired", ["-not_before", "20150101000000Z", "-not_after", "20250101000000Z"]);

class FakeMailer implements Mailer {
  sent: Mail[] = [];
  failNext = false;
  async send(mail: Mail): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("SendGrid is down");
    }
    this.sent.push(mail);
  }
}

class RecordingLogger implements Logger {
  lines: { level: string; event: string; fields: Record<string, unknown> }[] = [];
  info(event: string, fields: Record<string, unknown> = {}): void {
    this.lines.push({ level: "info", event, fields });
  }
  error(event: string, fields: Record<string, unknown> = {}): void {
    this.lines.push({ level: "error", event, fields });
  }
  last(): { level: string; event: string; fields: Record<string, unknown> } {
    const line = this.lines.at(-1);
    assert.ok(line, "nothing was logged");
    return line;
  }
  text(): string {
    return this.lines
      .map(({ fields }) =>
        Object.values(fields)
          .map((v) => (v instanceof Error ? (v.stack ?? v.message) : String(v)))
          .join(" "),
      )
      .join("\n");
  }
}

function testConfig(overrides: Partial<Config> = {}): Config {
  return makeConfig({
    baseDomain: "sandcats.io",
    nameservers: ["sandcats-ns1.sandstorm.io"],
    soaMailbox: "hostmaster.sandcats.io",
    apexIp: "127.0.0.1",
    dbPath: ":memory:",
    tlsCertPath: serverCert.certPath,
    tlsKeyPath: serverCert.keyPath,
    emailFrom: "support@sandstorm.io",
    bindAddress: "127.0.0.1",
    httpsPort: 0,
    httpPort: 0,
    ...overrides,
  });
}

interface Harness {
  store: Store;
  clock: { now: number };
  mailer: FakeMailer;
  log: RecordingLogger;
  config: Config;
  servers: ApiServers;
}

async function startHarness(overrides: Partial<Config> = {}): Promise<Harness> {
  const clock = { now: 1_700_000_000 };
  const store = new Store(":memory:", () => clock.now);
  const mailer = new FakeMailer();
  const log = new RecordingLogger();
  const config = testConfig(overrides);
  // httpPort: 0 here asks for an ephemeral plain-HTTP port (in config, 0 disables it).
  const servers = await startApiServers({ store, config, log, mailer, now: () => clock.now, httpPort: 0 });
  return { store, clock, mailer, log, config, servers };
}

// --- Client --------------------------------------------------------------------------------

interface CallOptions {
  fields?: Record<string, string>;
  /** Client key number, an explicit certificate, or null for none. */
  key?: number | Cert | null;
  method?: string;
  xSand?: boolean;
  accept?: string;
  headers?: Record<string, string>;
  /** Source address: 127.0.0.1 by default, 127.0.0.2 to look like a different machine. */
  from?: string;
  /** Raw body instead of `fields`. */
  body?: string | Buffer;
  /** Use plain HTTP instead of HTTPS. */
  plain?: boolean;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): Record<string, unknown>;
  serverCertCN?: string;
}

function call(h: Harness, path: string, options: CallOptions = {}): Promise<Reply> {
  const body = options.body ?? new URLSearchParams(options.fields ?? {}).toString();
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    ...(options.xSand === false ? {} : { "X-Sand": "cats" }),
    ...(options.accept ? { Accept: options.accept } : {}),
    ...options.headers,
  };
  const key = typeof options.key === "number" ? keys[options.key] : options.key;
  const common = {
    host: "127.0.0.1",
    path,
    method: options.method ?? "POST",
    headers,
    localAddress: options.from ?? "127.0.0.1",
    agent: false as const,
  };

  return new Promise((resolve, reject) => {
    const onResponse = (res: import("node:http").IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const peer = options.plain ? undefined : (res.socket as TLSSocket).getPeerCertificate?.();
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: text,
          json: () => JSON.parse(text) as Record<string, unknown>,
          serverCertCN: peer?.subject?.CN as string | undefined,
        });
      });
      res.on("error", reject);
    };
    const req = options.plain
      ? httpRequest({ ...common, port: h.servers.httpPort }, onResponse)
      : httpsRequest(
          {
            ...common,
            port: h.servers.httpsPort,
            rejectUnauthorized: false,
            ...(key ? { key: key.key, cert: key.cert } : {}),
          },
          onResponse,
        );
    req.on("error", reject);
    // Like Sandstorm's own client: write, then end (chunked when there is no length).
    if (options.method !== "GET" && options.method !== "HEAD") req.write(body);
    req.end();
  });
}

const IN_USE_TEXT =
  "This hostname is already in use. Type help if you need to recover access, or pick a new one.";

// --- Legacy integration tests --------------------------------------------------------------

describe("legacy integration tests", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.servers.close();
    h.store.close();
  });

  const register = (rawHostname: string, key: number | null, options: CallOptions = {}) =>
    call(h, "/register", { key, ...options, fields: { rawHostname, email: "benb@benb.org", ...options.fields } });

  test("test_register", async () => {
    // Register benb.
    let r = await register("benb", 1);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.headers["content-type"], "text/json");
    assert.deepEqual(r.json(), { success: true, text: "Successfully registered!" });
    const benb = h.store.getHost("benb");
    assert.equal(benb?.ip, "127.0.0.1");
    assert.equal(benb?.pubkey, keys[1]!.pubkey);
    assert.equal(benb?.email, "benb@benb.org");

    // No client certificate.
    r = await register("ben-b2", null);
    assert.equal(r.status, 400, r.body);
    assert.equal(r.json().text, "Your client is misconfigured. You need to provide a client certificate.");
    assert.equal(h.store.getHost("ben-b2"), undefined);

    // A blocked name, in either case.
    for (const name of ["ftp", "FTP"]) {
      r = await register(name, 2, { from: "127.0.0.2" });
      assert.equal(r.status, 400, r.body);
      assert.equal(r.json().text, IN_USE_TEXT);
      assert.deepEqual(r.json().error, { rawHostname: { hostnameUnused: true } });
    }
    assert.equal(h.store.getHost("ftp"), undefined);

    // Hyphens.
    for (const name of ["-shouldfail", "shouldfail-", "should--fail"]) {
      r = await register(name, 2);
      assert.equal(r.status, 400, `${name}: ${r.body}`);
      assert.deepEqual(r.json().error, { rawHostname: { extraHyphenRegexes: true } });
      assert.equal(h.store.getHost(name), undefined);
    }

    // Reusing benb's key.
    r = await register("ben-b2", 1);
    assert.equal(r.status, 400, r.body);
    assert.equal(
      r.json().text,
      "There is already a domain registered with this sandcats key. If you are re-installing, you can skip the Sandcats configuration process.",
    );

    // Bad email address.
    r = await register("ben-b2", 2, { fields: { email: "benb@benb" } });
    assert.equal(r.status, 400, r.body);
    assert.equal(r.json().text, "Please enter a valid email address.");

    // GET.
    r = await register("ben-b2", 2, { method: "GET" });
    assert.equal(r.status, 403, r.body);
    assert.deepEqual(r.json(), { text: "Must POST." });

    // No X-Sand header.
    r = await register("ben-b2", 2, { xSand: false });
    assert.equal(r.status, 403, r.body);
    assert.deepEqual(r.json(), { text: "Your client is misconfigured. You need X-Sand: cats" });

    // GET without the header: one response, the first check's.
    r = await register("ben-b2", 2, { method: "GET", xSand: false });
    assert.equal(r.status, 403);
    assert.deepEqual(r.json(), { text: "Must POST." });
    assert.equal(h.store.getHost("ben-b2"), undefined);

    // Forged forwarding headers are ignored: the address is the TCP peer's.
    r = await register("benb3", 3, {
      headers: { "X-Forwarded-For": "128.151.2.1", "X-Real-IP": "128.151.2.1" },
      fields: { ipAddress: "128.151.2.1" },
    });
    assert.equal(r.status, 200, r.body);
    assert.equal(h.store.getHost("benb3")?.ip, "127.0.0.1");

    // Steal benb with key 2, asking for plain text.
    r = await register("benb", 2, { from: "127.0.0.2", accept: "text/plain" });
    assert.equal(r.status, 400);
    assert.equal(r.headers["content-type"], "text/plain");
    assert.equal(r.body, IN_USE_TEXT);
    assert.equal(h.store.getHost("benb")?.pubkey, keys[1]!.pubkey);

    // Finally register ben-b2, in plain text.
    r = await register("ben-b2", 2, { accept: "text/plain" });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.headers["content-type"], "text/plain");
    assert.equal(r.body, "Successfully registered!");
    assert.equal(h.store.getHost("ben-b2")?.ip, "127.0.0.1");
  });

  test("test_recovery", async () => {
    const recover = (recoveryToken: string | undefined, key: number) =>
      call(h, "/recover", {
        key,
        from: "127.0.0.2",
        accept: "text/plain",
        fields: { rawHostname: "benb3", ...(recoveryToken ? { recoveryToken } : {}) },
      });
    const sendToken = (rawHostname: string, accept?: string) =>
      call(h, "/sendrecoverytoken", { key: null, fields: { rawHostname }, ...(accept ? { accept } : {}) });
    const fakeToken = "abcdefghijabcdefghijabcdefghijabcdefghij";

    // A made-up token.
    let r = await recover(fakeToken, 4);
    assert.equal(r.status, 400, r.body);
    assert.equal(r.body, "Bad recovery token.");

    // A domain that does not exist.
    r = await sendToken("nonexistent", "text/plain");
    assert.equal(r.status, 400);
    assert.equal(r.body, "There is no such domain. You can register it!");
    assert.equal(h.mailer.sent.length, 0);

    // A real token, mailed to benb3's owner.
    r = await sendToken("benb3");
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json(), { text: "OK! Sent a recovery token to your email." });
    assert.equal(h.mailer.sent.length, 1);
    const mail = h.mailer.sent[0]!;
    assert.equal(mail.to, "benb@benb.org");
    assert.equal(mail.subject, "Recovering your domain name");
    assert.deepEqual(mail.headers, {
      Precedence: "bulk",
      "Auto-Submitted": "auto-generated",
      "Auto-Response-Suppress": "OOF",
    });
    assert.match(mail.text, /benb3\.sandcats\.io/);
    const token = /^ {2}([0-9a-zA-Z]{40})$/m.exec(mail.text)?.[1];
    assert.ok(token, mail.text);
    assert.equal(h.store.getHost("benb3")?.recoveryToken, token);

    // The made-up token still fails.
    r = await recover(fakeToken, 4);
    assert.equal(r.status, 400);
    assert.equal(r.body, "Bad recovery token.");

    // No token at all.
    r = await recover(undefined, 4);
    assert.equal(r.status, 400);

    // The right token, but with a key that already owns a hostname (benb's).
    r = await recover(token, 1);
    assert.equal(r.status, 400);
    assert.equal(
      r.body,
      "There is already a domain registered with this sandcats key. If you are re-installing, you can skip the Sandcats configuration process.",
    );
    assert.equal(h.store.getHost("benb3")?.pubkey, keys[3]!.pubkey);

    // The right token with a fresh key.
    r = await recover(token, 4);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.body, "OK! You have recovered your domain. Next we will update your IP address.");
    const recovered = h.store.getHost("benb3");
    assert.equal(recovered?.pubkey, keys[4]!.pubkey);
    assert.equal(recovered?.recoveryToken, null);
    // The IP is not changed until /update.
    assert.equal(recovered?.ip, "127.0.0.1");
    assert.equal(h.mailer.sent.length, 2);
    assert.equal(h.mailer.sent[1]!.subject, "You successfully recovered your domain name");
    assert.equal(h.mailer.sent[1]!.to, "benb@benb.org");
    assert.match(h.mailer.sent[1]!.text, /benb3\.sandcats\.io\./);

    // The token works only once.
    r = await recover(token, 5);
    assert.equal(r.status, 400);
    assert.equal(r.body, "Bad recovery token.");

    // Three tokens for benb in quick succession: the third is refused.
    const before = h.mailer.sent.length;
    for (let i = 0; i < 3; i++) {
      r = await sendToken("benb", "text/plain");
      assert.equal(r.status, 200);
      assert.equal(r.body, i < 2 ? "OK! Sent a recovery token to your email." : "Too many attempts recently. Wait 15 minutes.");
    }
    assert.equal(h.mailer.sent.length, before + 2);

    // The installer's next step: /update with the new key, from the new machine.
    r = await call(h, "/update", { key: 4, from: "127.0.0.2", accept: "text/plain", fields: { rawHostname: "benb3" } });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.body, "Update successful.");
    assert.equal(h.store.getHost("benb3")?.ip, "127.0.0.2");

    r = await call(h, "/update", { key: 4, accept: "text/plain", fields: { rawHostname: "benb3" } });
    assert.equal(r.status, 200);
    assert.equal(h.store.getHost("benb3")?.ip, "127.0.0.1");
  });

  test("test_update", async () => {
    let r = await call(h, "/update", { key: 1, from: "127.0.0.2", fields: { rawHostname: "benb" } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json(), { text: "Update successful." });
    assert.equal(h.store.getHost("benb")?.ip, "127.0.0.2");

    // benb's key cannot update ben-b2.
    r = await call(h, "/update", { key: 1, from: "127.0.0.2", fields: { rawHostname: "ben-b2" } });
    assert.equal(r.status, 403, r.body);
    assert.equal(r.body, '{"error":"Not authorized."}');
    assert.equal(h.store.getHost("ben-b2")?.ip, "127.0.0.1");

    // In plain-text mode there is no text field, so the JSON is sent as text/plain.
    r = await call(h, "/update", { key: 1, accept: "text/plain", fields: { rawHostname: "ben-b2" } });
    assert.equal(r.status, 403);
    assert.equal(r.headers["content-type"], "text/plain");
    assert.equal(r.body, '{"error":"Not authorized."}');

    // Capitals in the hostname, and a forged X-Forwarded-For, which is ignored.
    r = await call(h, "/update", {
      key: 2,
      from: "127.0.0.2",
      headers: { "X-Forwarded-For": "128.151.2.1", "X-Real-IP": "128.151.2.1" },
      fields: { rawHostname: "BEN-B2" },
    });
    assert.equal(r.status, 200, r.body);
    assert.equal(h.store.getHost("ben-b2")?.ip, "127.0.0.2");
  });
});

// --- New behaviour and edge cases ----------------------------------------------------------

describe("API", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ acmeWebroot: join(dir, "webroot") });
    h.store.createHost({ hostname: "alice", pubkey: keys[1]!.pubkey, email: "alice@example.com", ip: "10.0.0.1" });
  });
  after(async () => {
    await h.servers.close();
    h.store.close();
  });

  test("an expired client certificate is accepted", async () => {
    let r = await call(h, "/register", {
      key: expiredCert,
      fields: { rawHostname: "oldtimer", email: "old@example.com" },
    });
    assert.equal(r.status, 200, r.body);
    assert.equal(h.store.getHost("oldtimer")?.pubkey, expiredCert.pubkey);

    r = await call(h, "/update", { key: expiredCert, from: "127.0.0.2", fields: { rawHostname: "oldtimer" } });
    assert.equal(r.status, 200, r.body);
    assert.equal(h.store.getHost("oldtimer")?.ip, "127.0.0.2");

    r = await call(h, "/acme-challenge", { key: expiredCert, fields: { rawHostname: "oldtimer", value: "x" } });
    assert.equal(r.status, 200, r.body);
  });

  test("no client certificate", async () => {
    let r = await call(h, "/update", { key: null, fields: { rawHostname: "alice" } });
    assert.equal(r.status, 400);
    assert.equal(r.json().text, "Your client is misconfigured. You need to provide a client certificate.");
    assert.deepEqual(r.json().error, { pubkey: { required: true } });

    r = await call(h, "/acme-challenge", { key: null, fields: { rawHostname: "alice", value: "x" } });
    assert.equal(r.status, 400);
    assert.deepEqual(h.store.getTxt("alice"), []);
  });

  test("update of an unknown hostname is 403", async () => {
    const r = await call(h, "/update", { key: 1, fields: { rawHostname: "nobody" } });
    assert.equal(r.status, 403);
    assert.deepEqual(r.json(), { error: "Not authorized." });
    assert.equal(h.log.last().fields.reason, "not authorized: no such hostname");
  });

  test("update with a malformed hostname is 400 (the bithaven case)", async () => {
    const r = await call(h, "/update", { key: 1, fields: { rawHostname: "sandstorm.alice" } });
    assert.equal(r.status, 400);
    assert.deepEqual(r.json().error, { rawHostname: { "Invalid format": true } });
    assert.equal(h.store.getHost("alice")?.ip, "10.0.0.1");
  });

  test("acme-challenge: add twice, then clear; always JSON; refreshes last_seen", async () => {
    h.clock.now += TOUCH_INTERVAL_SECONDS;
    let r = await call(h, "/acme-challenge", { key: 1, accept: "text/plain", fields: { rawHostname: "Alice", value: "first-value" } });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.headers["content-type"], "text/json");
    assert.deepEqual(r.json(), { text: "Update successful." });
    assert.equal(h.store.getHost("alice")?.lastSeen, h.clock.now);

    r = await call(h, "/acme-challenge", { key: 1, fields: { rawHostname: "alice", value: "second value ~" } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(h.store.getTxt("alice"), ["first-value", "second value ~"]);
    // The IP is not touched.
    assert.equal(h.store.getHost("alice")?.ip, "10.0.0.1");

    // No value: remove them all, but only after the grace period. Sandstorm clears as soon
    // as its first challenge has validated, before the second has been checked.
    r = await call(h, "/acme-challenge", { key: 1, fields: { rawHostname: "alice" } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(h.store.getTxt("alice"), ["first-value", "second value ~"]);
    h.clock.now += h.config.txtClearGraceSeconds - 1;
    assert.deepEqual(h.store.getTxt("alice"), ["first-value", "second value ~"]);
    h.clock.now += 1;
    assert.deepEqual(h.store.getTxt("alice"), []);

    // An empty value means the same.
    await call(h, "/acme-challenge", { key: 1, fields: { rawHostname: "alice", value: "v" } });
    r = await call(h, "/acme-challenge", { key: 1, fields: { rawHostname: "alice", value: "" } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(h.store.getTxt("alice"), ["v"]);
    h.clock.now += h.config.txtClearGraceSeconds;
    assert.deepEqual(h.store.getTxt("alice"), []);
  });

  test("acme-challenge: bad values and wrong keys", async () => {
    let r = await call(h, "/acme-challenge", { key: 1, fields: { rawHostname: "alice", value: "v".repeat(256) } });
    assert.equal(r.status, 400);
    assert.deepEqual(r.json().error, { value: { maxLength: true } });
    r = await call(h, "/acme-challenge", { key: 1, fields: { rawHostname: "alice", value: "line\nbreak" } });
    assert.equal(r.status, 400);
    r = await call(h, "/acme-challenge", { key: 2, fields: { rawHostname: "alice", value: "v" } });
    assert.equal(r.status, 403);
    assert.deepEqual(r.json(), { error: "Not authorized." });
    assert.deepEqual(h.store.getTxt("alice"), []);
  });

  test("a blocked host can neither update nor set challenges", async () => {
    h.store.createHost({ hostname: "blockme", pubkey: keys[5]!.pubkey, email: "b@example.com", ip: "10.0.0.5" });
    h.store.setBlocked("blockme", true);

    let r = await call(h, "/update", { key: 5, from: "127.0.0.2", fields: { rawHostname: "blockme" } });
    assert.equal(r.status, 403);
    assert.deepEqual(r.json(), { error: "Not authorized." });
    assert.equal(h.log.last().fields.reason, "not authorized: blocked");
    assert.equal(h.store.getHost("blockme")?.ip, "10.0.0.5");

    r = await call(h, "/acme-challenge", { key: 5, fields: { rawHostname: "blockme", value: "v" } });
    assert.equal(r.status, 403);
    assert.deepEqual(h.store.getTxt("blockme"), []);

    h.store.setBlocked("blockme", false);
    r = await call(h, "/update", { key: 5, from: "127.0.0.2", fields: { rawHostname: "blockme" } });
    assert.equal(r.status, 200);
  });

  test("a recovery token expires after 15 minutes", async () => {
    h.store.createHost({ hostname: "slow", pubkey: keys[2]!.pubkey, email: "slow@example.com", ip: "10.0.0.2" });
    const tokenFromMail = () => /^ {2}([0-9a-zA-Z]{40})$/m.exec(h.mailer.sent.at(-1)!.text)![1]!;

    let r = await call(h, "/sendrecoverytoken", { fields: { rawHostname: "slow" } });
    assert.equal(r.status, 200, r.body);
    let token = tokenFromMail();

    h.clock.now += 15 * 60 + 1;
    r = await call(h, "/recover", { key: 3, fields: { rawHostname: "slow", recoveryToken: token } });
    assert.equal(r.status, 400);
    assert.deepEqual(r.json(), { text: "Bad recovery token." });
    assert.equal(h.log.last().fields.reason, "expired token");
    assert.equal(h.store.getHost("slow")?.pubkey, keys[2]!.pubkey);

    // At exactly 15 minutes it still works (legacy: rejected only if staleness > 900 s).
    r = await call(h, "/sendrecoverytoken", { fields: { rawHostname: "slow" } });
    assert.equal(r.status, 200, r.body);
    token = tokenFromMail();
    h.clock.now += 15 * 60;
    r = await call(h, "/recover", { key: 3, fields: { rawHostname: "slow", recoveryToken: token } });
    assert.equal(r.status, 200, r.body);
    assert.equal(h.store.getHost("slow")?.pubkey, keys[3]!.pubkey);
  });

  test("the rate limit window moves with the clock", async () => {
    h.store.createHost({ hostname: "limited", pubkey: "f".repeat(40), email: "l@example.com", ip: null });
    const send = () => call(h, "/sendrecoverytoken", { accept: "text/plain", fields: { rawHostname: "LIMITED" } });
    assert.equal((await send()).body, "OK! Sent a recovery token to your email.");
    assert.equal((await send()).body, "OK! Sent a recovery token to your email.");
    assert.equal((await send()).body, "Too many attempts recently. Wait 15 minutes.");
    h.clock.now += 15 * 60 + 1;
    assert.equal((await send()).body, "OK! Sent a recovery token to your email.");
  });

  test("email failures: 500 when the token cannot be sent; logged only after recovery", async () => {
    h.store.createHost({ hostname: "mailfail", pubkey: "e".repeat(40), email: "m@example.com", ip: null });
    h.mailer.failNext = true;
    let r = await call(h, "/sendrecoverytoken", { accept: "text/plain", fields: { rawHostname: "mailfail" } });
    assert.equal(r.status, 500);
    assert.equal(r.body, "Sorry, we could not send the recovery email. Please try again later.");
    assert.equal(h.log.last().level, "error");

    r = await call(h, "/sendrecoverytoken", { fields: { rawHostname: "mailfail" } });
    assert.equal(r.status, 200);
    const token = /^ {2}([0-9a-zA-Z]{40})$/m.exec(h.mailer.sent.at(-1)!.text)![1]!;
    h.mailer.failNext = true;
    const freshKey = makeCert("client-mailfail");
    r = await call(h, "/recover", { key: freshKey, fields: { rawHostname: "mailfail", recoveryToken: token } });
    assert.equal(r.status, 200, r.body);
    assert.equal(h.store.getHost("mailfail")?.pubkey, freshKey.pubkey);
    assert.equal(h.log.last().level, "error");
  });

  test("/getcertificate is gone, whatever the method or headers", async () => {
    for (const options of [{}, { method: "GET", xSand: false }, { accept: "text/plain" }] as CallOptions[]) {
      const r = await call(h, "/getcertificate", { key: 1, ...options });
      assert.equal(r.status, 410);
      assert.equal(r.headers["content-type"], "text/json");
      assert.deepEqual(r.json(), {
        error:
          "Sandcats no longer issues TLS certificates. Please update to the latest version of Sandstorm and enable Let's Encrypt instead.",
      });
    }
  });

  test("bodies over 16 KiB are refused, with or without a length", async () => {
    const big = `rawHostname=alice&value=${"v".repeat(20 * 1024)}`;
    let r = await call(h, "/acme-challenge", { key: 1, body: big });
    assert.equal(r.status, 413);
    r = await call(h, "/acme-challenge", { key: 1, body: big, headers: { "Content-Length": String(big.length) } });
    assert.equal(r.status, 413);
    assert.deepEqual(h.store.getTxt("alice"), []);
    // The server is still fine.
    r = await call(h, "/update", { key: 1, fields: { rawHostname: "alice" } });
    assert.equal(r.status, 200);
  });

  test("unknown paths, and the dropped reservation endpoints, are 404", async () => {
    for (const path of ["/nope", "/reserve", "/registerreserved", "/register/", "/generate500"]) {
      const r = await call(h, path, { key: 1, fields: { rawHostname: "x" } });
      assert.equal(r.status, 404, path);
    }
    // The query string is ignored when routing.
    const r = await call(h, "/update?x=1", { key: 1, fields: { rawHostname: "alice" } });
    assert.equal(r.status, 200);
  });

  test("/ redirects to the docs; /terms and /privacy are served", async () => {
    for (const plain of [false, true]) {
      let r = await call(h, "/", { method: "GET", plain });
      assert.equal(r.status, 302);
      assert.equal(r.headers.location, "https://docs.sandstorm.io/en/latest/administering/sandcats/");

      for (const page of ["terms", "privacy"]) {
        r = await call(h, `/${page}`, { method: "GET", plain });
        assert.equal(r.status, 200);
        assert.match(String(r.headers["content-type"]), /^text\/html/);
        assert.equal(r.body, readFileSync(join(h.config.staticDir, `${page}.html`), "utf8"));
      }
    }
  });

  test("plain HTTP: ACME webroot, with traversal refused", async () => {
    const challengeDir = join(dir, "webroot", ".well-known", "acme-challenge");
    mkdirSync(challengeDir, { recursive: true });
    writeFileSync(join(challengeDir, "tok_EN-123"), "tok_EN-123.thumbprint");
    writeFileSync(join(dir, "webroot", "secret"), "do not serve");

    let r = await call(h, "/.well-known/acme-challenge/tok_EN-123", { method: "GET", plain: true });
    assert.equal(r.status, 200);
    assert.equal(r.body, "tok_EN-123.thumbprint");

    for (const path of [
      "/.well-known/acme-challenge/missing",
      "/.well-known/acme-challenge/../../secret",
      "/.well-known/acme-challenge/..%2F..%2Fsecret",
      "/.well-known/acme-challenge/",
      "/.well-known/acme-challenge/a/b",
      "/.well-known/acme-challenge/.",
    ]) {
      r = await call(h, path, { method: "GET", plain: true });
      assert.equal(r.status, 404, path);
      assert.doesNotMatch(r.body, /do not serve/);
    }

    // Not on HTTPS.
    r = await call(h, "/.well-known/acme-challenge/tok_EN-123", { method: "GET" });
    assert.equal(r.status, 404);
  });

  test("plain HTTP: API calls work but have no client certificate", async () => {
    let r = await call(h, "/update", { plain: true, fields: { rawHostname: "alice" } });
    assert.equal(r.status, 400);
    assert.deepEqual(r.json().error, { pubkey: { required: true } });
    r = await call(h, "/sendrecoverytoken", { plain: true, fields: { rawHostname: "nobody" } });
    assert.equal(r.status, 400);
  });

  test("every request is logged, without email addresses, tokens or TXT values", async () => {
    await call(h, "/update", { key: 1, fields: { rawHostname: "alice" } });
    const line = h.log.last();
    assert.equal(line.event, "api.update");
    assert.deepEqual(line.fields, { hostname: "alice", ip: "127.0.0.1", status: 200 });

    await call(h, "/register", { key: 2, fields: { rawHostname: "-bad", email: "x@example.com" } });
    assert.deepEqual(h.log.last().fields, {
      hostname: "-bad",
      ip: "127.0.0.1",
      status: 400,
      reason: "invalid:rawHostname.extraHyphenRegexes",
    });

    const text = h.log.text();
    for (const host of [h.store.getHost("alice"), h.store.getHost("slow"), h.store.getHost("limited")]) {
      assert.ok(host);
      assert.ok(!text.includes(host.email), host.email);
    }
    assert.ok(!text.includes("@example.com"));
    assert.ok(!text.includes("first-value"));
    assert.ok(!/[0-9a-zA-Z]{40}/.test(text.replace(/[0-9a-f]{40}/g, "")), "something token-like was logged");
    for (const mail of h.mailer.sent) {
      const token = /^ {2}([0-9a-zA-Z]{40})$/m.exec(mail.text)?.[1];
      if (token) assert.ok(!text.includes(token));
    }
  });
});

describe("server certificate and failures", () => {
  test("reloadCertificate picks up a renewed certificate, and keeps the old one if the files are bad", async () => {
    const certPath = join(dir, "live.crt");
    const keyPath = join(dir, "live.key");
    writeFileSync(certPath, serverCert.cert);
    writeFileSync(keyPath, serverCert.key);
    const h = await startHarness({ tlsCertPath: certPath, tlsKeyPath: keyPath });
    try {
      let r = await call(h, "/", { method: "GET" });
      assert.equal(r.serverCertCN, "server");

      writeFileSync(certPath, otherServerCert.cert);
      writeFileSync(keyPath, otherServerCert.key);
      h.servers.reloadCertificate();
      assert.equal(h.log.last().event, "api.certificate-reloaded");
      r = await call(h, "/", { method: "GET" });
      assert.equal(r.serverCertCN, "server-renewed");

      // Garbage, then a key that does not match the certificate.
      writeFileSync(certPath, "not a certificate");
      h.servers.reloadCertificate();
      assert.equal(h.log.last().event, "api.certificate-reload-failed");
      writeFileSync(certPath, serverCert.cert);
      h.servers.reloadCertificate();
      assert.equal(h.log.last().event, "api.certificate-reload-failed");

      r = await call(h, "/", { method: "GET" });
      assert.equal(r.status, 302);
      assert.equal(r.serverCertCN, "server-renewed");
    } finally {
      await h.servers.close();
      h.store.close();
    }
  });

  test("an unexpected exception is a 500, and the server carries on", async () => {
    const h = await startHarness({ staticDir: join(dir, "does-not-exist") });
    try {
      let r = await call(h, "/terms", { method: "GET" });
      assert.equal(r.status, 500);
      assert.deepEqual(r.json(), { error: "Internal server error." });
      const line = h.log.last();
      assert.equal(line.level, "error");
      assert.ok(line.fields.err instanceof Error);

      r = await call(h, "/", { method: "GET" });
      assert.equal(r.status, 302);
    } finally {
      await h.servers.close();
      h.store.close();
    }
  });

  test("with httpPort 0 in config and no override, there is no HTTP listener", async () => {
    const store = new Store(":memory:");
    const servers = await startApiServers({
      store,
      config: testConfig(),
      log: new RecordingLogger(),
      mailer: new FakeMailer(),
    });
    try {
      assert.equal(servers.httpPort, 0);
      assert.ok(servers.httpsPort > 0);
    } finally {
      await servers.close();
      store.close();
    }
  });
});

// --- Handler-level tests -------------------------------------------------------------------

describe("request handler", () => {
  function setup() {
    const clock = { now: 1_700_000_000 };
    const store = new Store(":memory:", () => clock.now);
    const log = new RecordingLogger();
    const mailer = new FakeMailer();
    const deps: ApiDeps = { store, config: testConfig(), log, mailer, now: () => clock.now };
    const handle = makeRequestHandler(deps);
    const request = (path: string, fields: Record<string, string>, extra: Partial<ApiRequest> = {}) =>
      handle({
        method: "POST",
        path,
        headers: { "x-sand": "cats" },
        body: new URLSearchParams(fields).toString(),
        pubkey: "a".repeat(40),
        clientIp: "1.2.3.4",
        plainHttp: false,
        ...extra,
      });
    return { store, log, request };
  }

  test("an IPv6 client cannot register or update, as legacy would refuse", async () => {
    const { store, request } = setup();
    let r = await request("/register", { rawHostname: "six", email: "a@b.org" }, { clientIp: "2001:db8::1" });
    assert.equal(r.status, 400);
    assert.deepEqual(JSON.parse(String(r.body)).error, { ipAddress: { "Invalid format": true } });
    assert.equal(store.getHost("six"), undefined);

    store.createHost({ hostname: "six", pubkey: "a".repeat(40), email: "a@b.org", ip: "1.2.3.4" });
    r = await request("/update", { rawHostname: "six" }, { clientIp: "2001:db8::1" });
    assert.equal(r.status, 400);
    assert.equal(store.getHost("six")?.ip, "1.2.3.4");
  });

  test("a registration that loses a race to another writer gets a 400, not a 500", async () => {
    const { store, request } = setup();
    const createHost = store.createHost.bind(store);
    store.createHost = (host) => {
      // Someone else takes the name between validation and insert.
      createHost({ ...host, pubkey: "b".repeat(40) });
      createHost(host);
    };
    const r = await request("/register", { rawHostname: "racy", email: "a@b.org" });
    assert.equal(r.status, 400);
    assert.equal(
      JSON.parse(String(r.body)).text,
      "This hostname is already in use. Type help if you need to recover access, or pick a new one.",
    );
  });

  test("a store failure is a logged 500", async () => {
    const { store, log, request } = setup();
    store.getHost = () => {
      throw new Error("database disk image is malformed");
    };
    const r = await request("/update", { rawHostname: "x" });
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(String(r.body)), { error: "Internal server error." });
    assert.equal(log.last().level, "error");
    assert.equal(log.last().event, "api.update");
  });
});
