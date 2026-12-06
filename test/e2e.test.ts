// End-to-end tests of the service as it runs in production: `node src/main.ts CONFIG` started as
// a child process and driven only from outside, through real sockets (DNS over UDP and TCP, UDP
// pings, HTTPS with client certificates made by the openssl CLI, plain HTTP) and the real
// command-line tools (tools/admin.ts, tools/import-legacy.ts) run as subprocesses. The database
// is inspected, and in places edited, with node:sqlite while the server is running, as an
// administrator would with the sqlite3 shell.
//
// Everything lives in one temporary directory and listens on 127.0.0.1. Clients appear to come
// from another machine by binding to 127.0.0.2 (any 127/8 address is local on Linux). Email is
// suppressed (no sendgridApiKey), so the recovery token is read from the database.
//
// Ports: pingPort and httpsPort are 0 and the bound ports are read from the "started" log line.
// Two listeners cannot work that way:
// - DNS: with dnsPort 0, UDP and TCP get different ephemeral ports and the "started" line reports
//   only the UDP one, so these tests pick a port free for both and configure it.
// - Plain HTTP: httpPort 0 in the config disables the listener, so a free port is picked too.
//
// Expiry: the first sweep runs FIRST_SWEEP_DELAY_MS (30 s) after startup, then hourly, and
// nothing triggers one sooner. To keep this file fast, the expiry tests start the server with a
// preloaded module (EXPIRY_SHIM) that shortens exactly that one timer; the sweep code itself is
// the real one. Set SANDCATS_E2E_REAL_EXPIRY_DELAY=1 to run without the shim and wait the real
// 30 seconds.

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import tls from "node:tls";

import dnsPacket from "dns-packet";
import type { DecodedPacket, RecordType } from "dns-packet";

import { FIRST_SWEEP_DELAY_MS } from "../src/expiry.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const MAIN = join(ROOT, "src", "main.ts");
const ADMIN = join(ROOT, "tools", "admin.ts");
const IMPORT = join(ROOT, "tools", "import-legacy.ts");

const BASE = "sandcats.io";
const APEX_IP = "192.0.2.1";
const DOCS_URL = "https://docs.example.test/sandcats";
const SECRET = "0123456789abcdef";
const NO_CERT_TEXT = "Your client is misconfigured. You need to provide a client certificate.";
const DAY = 24 * 60 * 60;

const REAL_EXPIRY_DELAY = process.env.SANDCATS_E2E_REAL_EXPIRY_DELAY === "1";
const EXPIRY_SHIM =
  "data:text/javascript," +
  encodeURIComponent(
    `const realSetTimeout = globalThis.setTimeout;
     globalThis.setTimeout = function (fn, ms, ...args) {
       return realSetTimeout(fn, ms === ${FIRST_SWEEP_DELAY_MS} ? 200 : ms, ...args);
     };`,
  );

// --- Temporary files and process cleanup ---------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "sandcats-e2e-"));
const running = new Set<ChildProcess>();

// If the test runner itself dies, take the servers with it.
process.on("exit", () => {
  for (const child of running) child.kill("SIGKILL");
});

after(async () => {
  await Promise.all(
    [...running].map(
      (child) =>
        new Promise<void>((resolve) => {
          child.once("close", () => resolve());
          child.kill("SIGKILL");
        }),
    ),
  );
  rmSync(dir, { recursive: true, force: true });
});

// --- Certificates --------------------------------------------------------------------------

function openssl(...args: string[]): string {
  return execFileSync("openssl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

interface Cert {
  name: string;
  keyPath: string;
  certPath: string;
  key: Buffer;
  cert: Buffer;
  /** Client cipher list to use with this certificate, if Node's default refuses it. */
  ciphers?: string;
}

/**
 * A self-signed certificate made with `openssl req -x509`. `newkey` is the -newkey argument
 * (default: an EC P-256 key); `extra` replaces the default "-days 3650".
 */
function makeCert(name: string, options: { newkey?: string; extra?: string[] } = {}): Cert {
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.crt`);
  const newkey = options.newkey
    ? ["-newkey", options.newkey]
    : ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];
  openssl(
    "req", "-x509", ...newkey, "-nodes", "-subj", `/CN=${name}`,
    "-keyout", keyPath, "-out", certPath, ...(options.extra ?? ["-days", "3650"]),
  );
  return { name, keyPath, certPath, key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

/** The fingerprint as `openssl x509 -fingerprint -sha1` prints it, lowercased, colons removed. */
function opensslFingerprint(cert: Cert): string {
  const out = openssl("x509", "-noout", "-fingerprint", "-sha1", "-in", cert.certPath);
  const match = /Fingerprint=([0-9A-Fa-f:]+)/.exec(out);
  assert.ok(match, `unexpected openssl output: ${out}`);
  return match[1]!.replace(/:/g, "").toLowerCase();
}

// Made up front: generating keys blocks the event loop, which would disturb timing in tests
// that run concurrently.
const certs = {
  serverA: makeCert("server-a", { extra: ["-days", "2"] }),
  serverB: makeCert("server-b", { extra: ["-days", "2"] }),
  // Sandstorm's installer makes RSA keys.
  alice: makeCert("client-alice", { newkey: "rsa:2048" }),
  aliceNew: makeCert("client-alice-new"),
  // Valid 2015-2025, like a server installed in 2015.
  expired: makeCert("client-expired", {
    extra: ["-not_before", "20150101000000Z", "-not_after", "20250101000000Z"],
  }),
  sha1: makeCert("client-sha1", { newkey: "rsa:2048", extra: ["-sha1", "-days", "3650"] }),
  // Node's TLS client refuses to present a 1024-bit key at its default security level ("ee key
  // too small"), so the test client lowers it. The server accepts such keys either way.
  rsa1024: { ...makeCert("client-rsa1024", { newkey: "rsa:1024" }), ciphers: "DEFAULT@SECLEVEL=0" },
  imported: makeCert("client-imported"),
  idle: makeCert("client-idle"),
};

// --- Ports and config ----------------------------------------------------------------------

/** A port on 127.0.0.1 that is free for both TCP and UDP right now. */
async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as net.AddressInfo).port;
    const udp = dgram.createSocket("udp4");
    const udpFree = await new Promise<boolean>((resolve) => {
      udp.once("error", () => resolve(false));
      udp.bind(port, "127.0.0.1", () => resolve(true));
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      udp.close();
    } catch {
      // Never bound.
    }
    if (udpFree) return port;
  }
  throw new Error("no port free for both TCP and UDP");
}

interface Instance {
  configPath: string;
  dbPath: string;
  webroot: string;
  tlsCertPath: string;
  tlsKeyPath: string;
  dnsPort: number;
  httpPort: number;
}

/** A directory with a config file, server certificate files and an ACME webroot. */
async function makeInstance(name: string, overrides: Record<string, unknown> = {}): Promise<Instance> {
  const base = join(dir, name);
  mkdirSync(join(base, "webroot", ".well-known", "acme-challenge"), { recursive: true });
  const tlsCertPath = join(base, "server.crt");
  const tlsKeyPath = join(base, "server.key");
  writeFileSync(tlsCertPath, certs.serverA.cert);
  writeFileSync(tlsKeyPath, certs.serverA.key);
  const instance: Instance = {
    configPath: join(base, "config.json"),
    dbPath: join(base, "sandcats.db"),
    webroot: join(base, "webroot"),
    tlsCertPath,
    tlsKeyPath,
    dnsPort: await freePort(),
    httpPort: await freePort(),
  };
  const config = {
    baseDomain: BASE,
    nameservers: ["sandcats-ns1.sandstorm.io", "sandcats-ns2.sandstorm.io"],
    soaMailbox: `hostmaster.${BASE}`,
    apexIp: APEX_IP,
    staticRecords: [{ name: BASE, type: "MX", priority: 10, value: "mx.sendgrid.net" }],
    bindAddress: "127.0.0.1",
    txtClearGraceSeconds: 2,
    dnsPort: instance.dnsPort,
    pingPort: 0,
    httpsPort: 0,
    httpPort: instance.httpPort,
    dbPath: instance.dbPath,
    tlsCertPath,
    tlsKeyPath,
    acmeWebroot: instance.webroot,
    sendgridApiKey: "",
    emailFrom: "support@example.test",
    docsUrl: DOCS_URL,
    ...overrides,
  };
  writeFileSync(instance.configPath, JSON.stringify(config, null, 2));
  return instance;
}

// --- The server process --------------------------------------------------------------------

interface Ports {
  dns: number;
  ping: number;
  https: number;
  http: number;
}

class ServerProcess {
  readonly child: ChildProcess;
  readonly lines: string[] = [];
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  ports: Ports = { dns: 0, ping: 0, https: 0, http: 0 };
  startedLine = "";
  /** Error lines a test provoked on purpose; errors() leaves them out. */
  readonly expectedErrors: RegExp[] = [];
  private isClosed = false;
  private readonly waiters = new Set<() => void>();

  constructor(configPath: string, nodeArgs: string[] = []) {
    this.child = spawn(process.execPath, [...nodeArgs, MAIN, configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(this.child);
    // "close" rather than "exit": it comes after the last output line has been read.
    this.closed = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        running.delete(this.child);
        this.isClosed = true;
        this.notify();
        resolve({ code, signal });
      });
    });
    for (const stream of [this.child.stdout!, this.child.stderr!]) {
      createInterface({ input: stream }).on("line", (line) => {
        this.lines.push(line);
        this.notify();
      });
    }
  }

  /** Start the server and wait for its "started" line. */
  static async start(configPath: string, nodeArgs: string[] = []): Promise<ServerProcess> {
    const server = new ServerProcess(configPath, nodeArgs);
    const line = await server.waitFor(/^info started /, { timeoutMs: 10_000 });
    server.startedLine = line;
    const port = (key: string): number => {
      const match = new RegExp(`\\b${key}=(\\d+)\\b`).exec(line);
      assert.ok(match, `no ${key} in: ${line}`);
      return Number(match[1]);
    };
    server.ports = { dns: port("dnsPort"), ping: port("pingPort"), https: port("httpsPort"), http: port("httpPort") };
    return server;
  }

  get alive(): boolean {
    return !this.isClosed;
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  /** Wait for a log line matching `pattern`, looking only at lines from index `from` on. */
  waitFor(pattern: RegExp, options: { from?: number; timeoutMs?: number } = {}): Promise<string> {
    const { from = 0, timeoutMs = 5000 } = options;
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(check);
      };
      const check = (): void => {
        const line = this.lines.slice(from).find((l) => pattern.test(l));
        if (line !== undefined) {
          done();
          resolve(line);
        } else if (this.isClosed) {
          done();
          reject(new Error(`process exited while waiting for ${pattern}; output:\n${this.output()}`));
        }
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${pattern}; output:\n${this.output()}`));
      }, timeoutMs);
      this.waiters.add(check);
      check();
    });
  }

  output(): string {
    return this.lines.slice(-60).join("\n");
  }

  /** Log lines at error level, other than expected ones. */
  errors(): string[] {
    return this.lines.filter(
      (line) => line.startsWith("error ") && !this.expectedErrors.some((pattern) => pattern.test(line)),
    );
  }

  /** Send a signal and wait for the process to exit. */
  async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }> {
    const start = performance.now();
    if (this.alive) this.child.kill(signal);
    const result = await this.closed;
    return { ...result, ms: performance.now() - start };
  }
}

// --- DNS client ----------------------------------------------------------------------------

/** Send one datagram from `from` and wait up to `waitMs` for a reply; null if none came. */
function udpExchange(port: number, payload: Buffer, from = "127.0.0.1", waitMs = 2000): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    const finish = (value: Buffer | null): void => {
      clearTimeout(timer);
      socket.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), waitMs);
    socket.on("message", (message) => finish(message));
    socket.on("error", (err) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    });
    socket.bind(0, from, () => socket.send(payload, port, "127.0.0.1"));
  });
}

function frame(message: Buffer): Buffer {
  const framed = Buffer.alloc(2 + message.length);
  framed.writeUInt16BE(message.length, 0);
  message.copy(framed, 2);
  return framed;
}

/**
 * Write `data` (one or more framed messages) on a new TCP connection and read responses until
 * one with ID `wantId` arrives. Returns that one; others are skipped.
 */
function tcpDnsExchange(port: number, data: Buffer, wantId: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let pending = Buffer.alloc(0);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error(`DNS over TCP: no response with ID ${wantId} before timeout`));
    });
    socket.on("connect", () => socket.write(data));
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2 && pending.length >= 2 + pending.readUInt16BE(0)) {
        const length = pending.readUInt16BE(0);
        const message = pending.subarray(2, 2 + length);
        pending = pending.subarray(2 + length);
        if (message.length >= 2 && message.readUInt16BE(0) === wantId) {
          socket.destroy();
          resolve(message);
          return;
        }
      }
    });
    socket.on("error", reject);
  });
}

function encodeQuery(name: string, type: string, id: number): Buffer {
  return dnsPacket.encode({
    type: "query",
    id,
    flags: 0,
    questions: [{ name, type: type as RecordType, class: "IN" }],
  });
}

async function dnsQuery(s: ServerProcess, name: string, type = "A", transport: "udp" | "tcp" = "udp"): Promise<DecodedPacket> {
  const id = randomBytes(2).readUInt16BE(0);
  const query = encodeQuery(name, type, id);
  let response: Buffer | null;
  if (transport === "udp") {
    response = await udpExchange(s.ports.dns, query);
  } else {
    response = await tcpDnsExchange(s.ports.dns, frame(query), id);
  }
  assert.ok(response, `no DNS response to ${name} ${type} over ${transport}`);
  const packet = dnsPacket.decode(response);
  assert.equal(packet.id, id);
  return packet;
}

function rcodeOf(packet: DecodedPacket): string {
  return (packet as unknown as { rcode: string }).rcode;
}

function addressesOf(packet: DecodedPacket): string[] {
  return (packet.answers ?? []).filter((a) => a.type === "A").map((a) => (a as { data: string }).data);
}

function txtOf(packet: DecodedPacket): string[] {
  return (packet.answers ?? [])
    .filter((a) => a.type === "TXT")
    .map((a) => (a as { data: Buffer[] }).data.map((b) => b.toString()).join(""))
    .sort();
}

/** Assert that `name` has exactly the A record `ip`, the answer echoing the name's case. */
async function assertA(s: ServerProcess, name: string, ip: string, transport: "udp" | "tcp" = "udp"): Promise<void> {
  const packet = await dnsQuery(s, name, "A", transport);
  assert.equal(rcodeOf(packet), "NOERROR", `${name}: ${rcodeOf(packet)}`);
  assert.equal(packet.flag_aa, true);
  assert.deepEqual(addressesOf(packet), [ip], name);
  assert.equal(packet.answers?.[0]?.name, name);
}

async function assertNxDomain(s: ServerProcess, name: string): Promise<void> {
  const packet = await dnsQuery(s, name, "A");
  assert.equal(rcodeOf(packet), "NXDOMAIN", `${name}: expected NXDOMAIN, got ${rcodeOf(packet)} ${JSON.stringify(addressesOf(packet))}`);
  assert.equal(packet.authorities?.[0]?.type, "SOA");
}

async function assertTxt(s: ServerProcess, hostname: string, values: string[]): Promise<void> {
  const packet = await dnsQuery(s, `_acme-challenge.${hostname}.${BASE}`, "TXT");
  assert.equal(rcodeOf(packet), "NOERROR");
  assert.deepEqual(txtOf(packet), [...values].sort());
  if (values.length === 0) {
    // NODATA: empty answer, SOA in the authority section.
    assert.deepEqual(packet.answers, []);
    assert.equal(packet.authorities?.[0]?.type, "SOA");
  }
}

// --- Ping client ---------------------------------------------------------------------------

/**
 * Send "<hostname> <secret>" from `from`. Returns the reply, or null if none came within
 * `waitMs`. Waiting for silence takes the whole wait, so keep that short.
 */
async function ping(s: ServerProcess, hostname: string, from = "127.0.0.1", waitMs = 400): Promise<string | null> {
  const reply = await udpExchange(s.ports.ping, Buffer.from(`${hostname} ${SECRET}`), from, waitMs);
  return reply === null ? null : reply.toString("latin1");
}

async function assertPingReply(s: ServerProcess, hostname: string, from = "127.0.0.1"): Promise<void> {
  assert.equal(await ping(s, hostname, from, 2000), SECRET, `expected a ping reply for ${hostname} from ${from}`);
}

async function assertPingSilent(s: ServerProcess, hostname: string, from = "127.0.0.1"): Promise<void> {
  assert.equal(await ping(s, hostname, from), null, `expected no ping reply for ${hostname} from ${from}`);
}

/**
 * Connect, send `payload` (then FIN if `end`), and wait for the connection to close. Reports
 * whether the server closed it or it was still open after `waitMs`.
 */
function sendGarbage(port: number, payload: Buffer, end = false, waitMs = 3000): Promise<"closed by server" | "still open"> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => (end ? socket.end(payload) : socket.write(payload)));
    socket.resume(); // Discard whatever the server answers, or "close" never comes.
    socket.setTimeout(waitMs, () => {
      socket.destroy();
      resolve("still open");
    });
    socket.on("close", () => resolve("closed by server"));
    socket.on("error", () => {});
  });
}

// --- HTTPS client --------------------------------------------------------------------------

interface CallOptions {
  fields?: Record<string, string>;
  /** Raw body instead of `fields`. */
  body?: string | Buffer;
  /** Client certificate; none if absent or null. */
  cert?: Cert | null;
  /** Local source address. */
  from?: string;
  method?: string;
  headers?: Record<string, string>;
  /** A TLS session to resume. */
  session?: Buffer;
  maxVersion?: tls.SecureVersion;
  /** Use the plain HTTP listener. */
  plain?: boolean;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json(): Record<string, unknown>;
  /** TLS only. */
  reused: boolean;
  session: Buffer | undefined;
  serverCN: string | undefined;
  protocol: string | null;
}

/** One request on a fresh connection, using Node's HTTP client over our own TLS socket. */
function call(s: ServerProcess, path: string, options: CallOptions = {}): Promise<Reply> {
  const body = options.body ?? new URLSearchParams(options.fields ?? {}).toString();
  const method = options.method ?? "POST";
  const from = options.from ?? "127.0.0.1";
  const info = { reused: false, serverCN: undefined as string | undefined, protocol: null as string | null };
  let session: Buffer | undefined;
  let tlsSocket: tls.TLSSocket | undefined;

  const createConnection = (): net.Socket => {
    if (options.plain) return net.connect({ port: s.ports.http, host: "127.0.0.1", localAddress: from });
    tlsSocket = tls.connect({
      // tls.connect passes localAddress through, but its typings lack it; bring our own socket.
      socket: net.connect({ port: s.ports.https, host: "127.0.0.1", localAddress: from }),
      servername: BASE,
      rejectUnauthorized: false,
      ...(options.session ? { session: options.session } : {}),
      ...(options.maxVersion ? { maxVersion: options.maxVersion } : {}),
      ...(options.cert ? { key: options.cert.key, cert: options.cert.cert } : {}),
      ...(options.cert?.ciphers ? { ciphers: options.cert.ciphers } : {}),
    });
    const socket = tlsSocket;
    socket.on("session", (s: Buffer) => {
      session = s;
    });
    socket.once("secureConnect", () => {
      info.reused = socket.isSessionReused();
      const cn = socket.getPeerCertificate().subject?.CN;
      info.serverCN = Array.isArray(cn) ? cn[0] : cn;
      info.protocol = socket.getProtocol();
    });
    return socket;
  };

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: BASE,
      "X-Sand": "cats",
      Connection: "close",
      ...(method === "GET" || method === "HEAD"
        ? {}
        : { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)) }),
      ...options.headers,
    };
    const req = httpRequest({ createConnection, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: text,
          json: () => JSON.parse(text) as Record<string, unknown>,
          ...info,
          session: session ?? tlsSocket?.getSession(),
        });
      });
    });
    req.on("error", reject);
    if (method !== "GET" && method !== "HEAD") req.write(body);
    req.end();
  });
}

const register = (s: ServerProcess, hostname: string, cert: Cert | null, from?: string) =>
  call(s, "/register", { cert, from, fields: { rawHostname: hostname, email: `${hostname}@example.test` } });

const update = (s: ServerProcess, hostname: string, cert: Cert | null, from?: string, extra: CallOptions = {}) =>
  call(s, "/update", { cert, from, fields: { rawHostname: hostname }, ...extra });

const acme = (s: ServerProcess, hostname: string, cert: Cert, value?: string) =>
  call(s, "/acme-challenge", { cert, fields: { rawHostname: hostname, ...(value === undefined ? {} : { value }) } });

async function assertOk(promise: Promise<Reply>, text?: string): Promise<Reply> {
  const reply = await promise;
  assert.equal(reply.status, 200, reply.body);
  if (text !== undefined) assert.equal(reply.json().text, text);
  return reply;
}

// --- Database and tools --------------------------------------------------------------------

type Row = Record<string, string | number | null>;

/** Open the live database (as an admin with the sqlite3 shell would), run `fn`, close it. */
function withDb<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

function hostRow(path: string, hostname: string): Row | undefined {
  return withDb(path, (db) => db.prepare("SELECT * FROM hosts WHERE hostname = ?").get(hostname) as Row | undefined);
}

/** Run a script under node, asynchronously so that concurrent tests keep their timing. */
function runNode(script: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function admin(dbPath: string, ...args: string[]): Promise<string> {
  const result = await runNode(ADMIN, ["--db", dbPath, ...args]);
  assert.equal(result.status, 0, `admin ${args.join(" ")} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

// --- Tests ---------------------------------------------------------------------------------

// The groups below use separate processes, databases and ports, and run concurrently. Within a
// group, tests run in order and build on each other's state.
describe("end to end", { concurrency: true, timeout: 60_000 }, () => {
  describe("one server process, from startup to shutdown", { concurrency: false }, () => {
    let instance: Instance;
    let s: ServerProcess;

    before(async () => {
      instance = await makeInstance("main");
      s = await ServerProcess.start(instance.configPath);
    });
    after(async () => {
      if (s?.alive) await s.stop("SIGKILL");
    });

    test("1. startup: logs the started line and listens on every port", async () => {
      assert.match(s.startedLine, new RegExp(`^info started baseDomain=${BASE} db=\\S+ dnsPort=\\d+ dnsTcpPort=\\d+ pingPort=\\d+ httpsPort=\\d+ httpPort=\\d+ hosts=0$`));
      assert.equal(s.ports.dns, instance.dnsPort);
      assert.equal(s.ports.http, instance.httpPort);
      assert.ok(s.ports.ping > 0 && s.ports.https > 0);

      // DNS over UDP and TCP.
      await assertA(s, BASE, APEX_IP, "udp");
      await assertA(s, BASE, APEX_IP, "tcp");
      const mx = await dnsQuery(s, BASE, "MX", "tcp");
      assert.deepEqual(mx.answers?.map((a) => (a as { data: unknown }).data), [{ preference: 10, exchange: "mx.sendgrid.net" }]);

      // Ping: an unknown host gets its secret back.
      await assertPingReply(s, "nobody");

      // HTTPS, presenting the configured certificate.
      let r = await call(s, "/", { method: "GET" });
      assert.equal(r.status, 302);
      assert.equal(r.headers.location, DOCS_URL);
      assert.equal(r.serverCN, "server-a");
      r = await call(s, "/terms", { method: "GET" });
      assert.equal(r.status, 200);
      assert.match(r.body, /<html/i);

      // Plain HTTP, with the certbot webroot.
      writeFileSync(join(instance.webroot, ".well-known", "acme-challenge", "tok-123_abc"), "tok-123_abc.thumbprint");
      r = await call(s, "/.well-known/acme-challenge/tok-123_abc", { method: "GET", plain: true });
      assert.equal(r.status, 200);
      assert.equal(r.body, "tok-123_abc.thumbprint");
      r = await call(s, "/", { method: "GET", plain: true });
      assert.equal(r.status, 302);
    });

    test("2. client lifecycle: register, DNS, pings, ACME challenges", async () => {
      const r = await register(s, "alice", certs.alice);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.headers["content-type"], "text/json");
      assert.deepEqual(r.json(), { success: true, text: "Successfully registered!" });

      await assertA(s, `alice.${BASE}`, "127.0.0.1");
      await assertA(s, `a.deep.wildcard.alice.${BASE}`, "127.0.0.1", "tcp");
      await assertA(s, `ALICE.Sandcats.IO`, "127.0.0.1");

      // The registered address pings: silence. An unknown host: the secret.
      await assertPingSilent(s, "alice");
      await assertPingReply(s, "no-such-host");

      // A wildcard certificate needs two challenges at once.
      await assertOk(acme(s, "alice", certs.alice, "challenge-one"), "Update successful.");
      await assertOk(acme(s, "alice", certs.alice, "challenge-two"), "Update successful.");
      await assertTxt(s, "alice", ["challenge-one", "challenge-two"]);
      // Clearing takes effect only after the grace period: Sandstorm clears as soon as its
      // first challenge has validated, before the second has been checked.
      await assertOk(acme(s, "alice", certs.alice), "Update successful.");
      await assertTxt(s, "alice", ["challenge-one", "challenge-two"]);
      await new Promise((resolve) => setTimeout(resolve, 2100));
      await assertTxt(s, "alice", []);
    });

    test("3. IP change: /update from another address moves DNS, and pings follow", async () => {
      await assertOk(update(s, "alice", certs.alice, "127.0.0.2"), "Update successful.");
      await assertA(s, `alice.${BASE}`, "127.0.0.2");
      await assertA(s, `www.alice.${BASE}`, "127.0.0.2", "tcp");
      // The old address no longer matches, so it is told to update; the new one is not.
      await assertPingReply(s, "alice", "127.0.0.1");
      await assertPingSilent(s, "alice", "127.0.0.2");
    });

    test("4. recovery: token by (suppressed) email, read from the database, new key", async () => {
      const lineCount = s.lines.length;
      await assertOk(
        call(s, "/sendrecoverytoken", { fields: { rawHostname: "alice" } }),
        "OK! Sent a recovery token to your email.",
      );
      await s.waitFor(/^info email\.suppressed subject="Recovering your domain name"/, { from: lineCount });

      // The database is readable while the server runs.
      const token = hostRow(instance.dbPath, "alice")?.recovery_token;
      assert.equal(typeof token, "string");
      assert.match(token as string, /^[0-9A-Za-z]{40}$/);

      await assertOk(
        call(s, "/recover", { cert: certs.aliceNew, fields: { rawHostname: "alice", recoveryToken: token as string } }),
        "OK! You have recovered your domain. Next we will update your IP address.",
      );
      await s.waitFor(/^info email\.suppressed subject="You successfully recovered your domain name"/, { from: lineCount });
      assert.equal(hostRow(instance.dbPath, "alice")?.recovery_token, null);

      // The installer then calls /update with the new key.
      await assertOk(update(s, "alice", certs.aliceNew), "Update successful.");
      await assertA(s, `alice.${BASE}`, "127.0.0.1");

      // The old key is refused, and the token cannot be used twice.
      const old = await update(s, "alice", certs.alice, "127.0.0.2");
      assert.equal(old.status, 403);
      assert.deepEqual(old.json(), { error: "Not authorized." });
      const again = await call(s, "/recover", {
        cert: certs.expired,
        fields: { rawHostname: "alice", recoveryToken: token as string },
      });
      assert.equal(again.status, 400);
      assert.equal(again.json().text, "Bad recovery token.");
      await assertA(s, `alice.${BASE}`, "127.0.0.1");
    });

    test("5. admin tool against the live database", async () => {
      // block: the very next query is NXDOMAIN, updates are refused, pings are ignored.
      const blocked = JSON.parse(await admin(instance.dbPath, "--json", "block", "alice", "--note", "e2e"));
      assert.equal(blocked.ok, true);
      await assertNxDomain(s, `alice.${BASE}`);
      await assertNxDomain(s, `deep.alice.${BASE}`);
      const refused = await update(s, "alice", certs.aliceNew);
      assert.equal(refused.status, 403);
      assert.equal((await acme(s, "alice", certs.aliceNew, "x")).status, 403);
      await assertPingSilent(s, "alice");

      // unblock: the address was cleared by block; the next /update restores it.
      await admin(instance.dbPath, "unblock", "alice");
      await assertNxDomain(s, `alice.${BASE}`);
      await assertOk(update(s, "alice", certs.aliceNew), "Update successful.");
      await assertA(s, `alice.${BASE}`, "127.0.0.1");

      // set-email.
      await admin(instance.dbPath, "set-email", "alice", "alice-new@example.test");
      const shown = JSON.parse(await admin(instance.dbPath, "--json", "show", "alice"));
      assert.equal(shown.email, "alice-new@example.test");
      assert.equal(shown.ip, "127.0.0.1");
      assert.equal(shown.blocked, false);
      assert.deepEqual(
        shown.adminLog.map((e: { command: string }) => e.command).sort(),
        ["block", "set-email", "unblock"],
      );

      // clear-ip: NXDOMAIN at once; the next ping gets a reply, so a real client re-registers
      // its address with /update.
      await admin(instance.dbPath, "clear-ip", "alice");
      await assertNxDomain(s, `alice.${BASE}`);
      await assertPingReply(s, "alice");
      await assertOk(update(s, "alice", certs.aliceNew), "Update successful.");
      await assertA(s, `alice.${BASE}`, "127.0.0.1");
      await assertPingSilent(s, "alice");
    });

    test("7. client certificates: expired, SHA-1 signed, 1024-bit RSA, none", async () => {
      // Each check is recorded separately so one failure does not hide the others.
      const failures: string[] = [];
      for (const [hostname, cert] of [
        ["oldtimer", certs.expired],
        ["sha1host", certs.sha1],
        ["smallkey", certs.rsa1024],
      ] as const) {
        try {
          const r = await register(s, hostname, cert);
          assert.equal(r.status, 200, r.body);
          assert.equal(hostRow(instance.dbPath, hostname)?.pubkey, opensslFingerprint(cert));
          await assertOk(update(s, hostname, cert, "127.0.0.2"), "Update successful.");
          await assertA(s, `${hostname}.${BASE}`, "127.0.0.2");
        } catch (err) {
          failures.push(`${hostname} (${cert.name}): ${(err as Error).message}`);
        }
      }
      assert.deepEqual(failures, []);

      const r = await update(s, "alice", null);
      assert.equal(r.status, 400);
      assert.equal(r.json().text, NO_CERT_TEXT);
      const plain = await update(s, "alice", null, undefined, { headers: { Accept: "text/plain" } });
      assert.equal(plain.status, 400);
      assert.equal(plain.body, NO_CERT_TEXT);
    });

    for (const maxVersion of ["TLSv1.3", "TLSv1.2"] as const) {
      test(`8. TLS session resumption (${maxVersion}) keeps the client certificate identity`, async () => {
        const first = await assertOk(update(s, "alice", certs.aliceNew, "127.0.0.1", { maxVersion }));
        assert.equal(first.protocol, maxVersion);
        assert.equal(first.reused, false);
        assert.ok(first.session, "no session to resume");

        // Resume, from another address so that a 200 is visibly this request's doing.
        const second = await update(s, "alice", certs.aliceNew, "127.0.0.2", { maxVersion, session: first.session });
        assert.equal(second.reused, true, "the second connection did not resume the session");
        assert.equal(second.status, 200, `resumed session: ${second.status} ${second.body}`);
        await assertA(s, `alice.${BASE}`, "127.0.0.2");

        // A resumed session carries the identity it was made with, not the certificate the
        // client now offers.
        const third = await update(s, "alice", certs.alice, "127.0.0.1", { maxVersion, session: first.session });
        assert.equal(third.reused, true);
        assert.equal(third.status, 200, third.body);
        await assertA(s, `alice.${BASE}`, "127.0.0.1");
      });
    }

    test("9. SIGHUP reloads the server certificate without dropping service", async () => {
      writeFileSync(instance.tlsCertPath, certs.serverB.cert);
      writeFileSync(instance.tlsKeyPath, certs.serverB.key);
      let lineCount = s.lines.length;
      s.child.kill("SIGHUP");
      await s.waitFor(/^info api\.certificate-reloaded$/, { from: lineCount });
      assert.ok(s.alive);

      const r = await update(s, "alice", certs.aliceNew);
      assert.equal(r.serverCN, "server-b");
      assert.equal(r.status, 200, r.body);
      await assertA(s, `alice.${BASE}`, "127.0.0.1");

      // A broken certificate file is reported and the current certificate stays in use.
      writeFileSync(instance.tlsCertPath, "not a certificate");
      s.expectedErrors.push(/^error api\.certificate-reload-failed /);
      lineCount = s.lines.length;
      s.child.kill("SIGHUP");
      await s.waitFor(/^error api\.certificate-reload-failed /, { from: lineCount });
      const afterBad = await update(s, "alice", certs.aliceNew);
      assert.equal(afterBad.serverCN, "server-b");
      assert.equal(afterBad.status, 200);
      writeFileSync(instance.tlsCertPath, certs.serverB.cert);
    });

    test("11. robustness: garbage on every listener", async () => {
      const random = (n: number): Buffer => randomBytes(n);

      // DNS over UDP: empty, short, header-only, random, and a header claiming 65535 questions.
      const bogusHeader = Buffer.from([0x12, 0x34, 0x01, 0x00, 0xff, 0xff, 0, 0, 0, 0, 0, 0]);
      for (const payload of [Buffer.alloc(0), random(1), random(11), random(12), bogusHeader, random(512), random(4000)]) {
        await udpExchange(s.ports.dns, payload, "127.0.0.1", 50);
      }

      // DNS over TCP: random bytes, then a well-framed but malformed message followed by a real
      // query on the same connection, which must still be answered.
      assert.equal(await sendGarbage(s.ports.dns, random(3000), true), "closed by server");
      const answer = await tcpDnsExchange(
        s.ports.dns,
        Buffer.concat([frame(Buffer.concat([bogusHeader, random(28)])), frame(encodeQuery(`alice.${BASE}`, "A", 77))]),
        77,
      );
      assert.deepEqual(addressesOf(dnsPacket.decode(answer)), ["127.0.0.1"]);

      // Ping: empty, random, oversized, odd separators.
      for (const payload of [
        Buffer.alloc(0),
        random(64),
        random(9000),
        Buffer.from(" "),
        Buffer.from(`alice  ${SECRET}`),
        Buffer.from(`ÿþ ${SECRET}`, "latin1"),
      ]) {
        await udpExchange(s.ports.ping, payload, "127.0.0.1", 50);
      }

      // HTTPS port: plain text, random bytes, and a TLS handshake that never finishes (left
      // open while the server is checked below).
      for (const payload of [Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n"), random(2000)]) {
        assert.equal(await sendGarbage(s.ports.https, payload), "closed by server");
      }
      const halfHandshake = net.connect(s.ports.https, "127.0.0.1", () => {
        // A record header announcing a 512-byte ClientHello, then only its first bytes.
        halfHandshake.write(Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03]), random(20)]));
      });
      halfHandshake.on("error", () => {});
      try {
        // Plain HTTP port: random bytes.
        assert.equal(await sendGarbage(s.ports.http, random(2000)), "closed by server");

        // Oversized POST bodies: 20 KiB is answered 413; 2 MiB may be cut off mid-upload.
        const big = await call(s, "/update", { cert: certs.aliceNew, body: `rawHostname=alice&x=${"v".repeat(20 * 1024)}` });
        assert.equal(big.status, 413);
        try {
          const huge = await call(s, "/update", { cert: certs.aliceNew, body: Buffer.alloc(2 * 1024 * 1024, "a") });
          assert.equal(huge.status, 413);
        } catch (err) {
          assert.match((err as NodeJS.ErrnoException).code ?? "", /^(ECONNRESET|EPIPE)$/, String(err));
        }

        // Still alive and serving, with the unfinished handshake still open.
        assert.ok(s.alive);
        await assertA(s, `alice.${BASE}`, "127.0.0.1");
        await assertA(s, `alice.${BASE}`, "127.0.0.1", "tcp");
        await assertOk(update(s, "alice", certs.aliceNew), "Update successful.");
        await assertPingSilent(s, "alice");
        assert.deepEqual(s.errors(), []);
      } finally {
        halfHandshake.destroy();
      }
    });

    test("10. durability: SIGTERM, restart, SIGKILL, restart", async () => {
      await assertOk(acme(s, "alice", certs.aliceNew, "durable-txt"));
      const registered = withDb(instance.dbPath, (db) => (db.prepare("SELECT count(*) AS n FROM hosts").get() as Row).n);
      assert.equal(registered, 4);

      // SIGTERM: prompt, clean exit.
      const stopped = await s.stop("SIGTERM");
      assert.equal(stopped.code, 0);
      assert.equal(stopped.signal, null);
      assert.ok(stopped.ms < 3000, `SIGTERM took ${Math.round(stopped.ms)} ms`);
      assert.ok(s.lines.includes("info stopping signal=SIGTERM"));
      assert.deepEqual(s.errors(), []);

      // Everything is still served after a restart on the same database.
      s = await ServerProcess.start(instance.configPath);
      assert.match(s.startedLine, / hosts=4$/);
      await assertA(s, `alice.${BASE}`, "127.0.0.1");
      await assertTxt(s, "alice", ["durable-txt"]);
      for (const hostname of ["oldtimer", "sha1host", "smallkey"]) {
        await assertA(s, `${hostname}.${BASE}`, "127.0.0.2");
      }
      // The certificate it was stopped with (server-b) is what it starts with.
      await assertOk(update(s, "alice", certs.aliceNew));

      // SIGKILL right after two acknowledged writes: both survive.
      await assertOk(update(s, "alice", certs.aliceNew, "127.0.0.2"));
      await assertOk(acme(s, "alice", certs.aliceNew, "acknowledged-before-kill"));
      const killed = await s.stop("SIGKILL");
      assert.equal(killed.signal, "SIGKILL");

      s = await ServerProcess.start(instance.configPath);
      await assertA(s, `alice.${BASE}`, "127.0.0.2");
      await assertTxt(s, "alice", ["durable-txt", "acknowledged-before-kill"]);
      await assertOk(update(s, "alice", certs.aliceNew, "127.0.0.1"));

      const final = await s.stop("SIGTERM");
      assert.equal(final.code, 0);
      assert.deepEqual(s.errors(), []);
    });
  });

  describe("legacy import, then idle expiry in the running server", { concurrency: false }, () => {
    let instance: Instance;
    let s: ServerProcess;
    const now = nowSeconds();

    before(async () => {
      instance = await makeInstance("imported");
      // A synthetic mongoexport of userRegistrations (JSON lines, mongoexport 2.4 spacing).
      const docs = [
        { _id: "a1", hostname: "imported1", ipAddress: "198.51.100.7", publicKeyId: opensslFingerprint(certs.imported), emailAddress: "one@example.test" },
        { _id: "a2", hostname: "imported2", ipAddress: "198.51.100.8", publicKeyId: "2".repeat(40), emailAddress: "two@example.test" },
        { _id: "a3", hostname: "idle", ipAddress: "198.51.100.9", publicKeyId: opensslFingerprint(certs.idle), emailAddress: "idle@example.test" },
        { _id: "a4", hostname: "noip", publicKeyId: "4".repeat(40), emailAddress: "four@example.test", recoveryData: null },
      ];
      const input = join(dir, "imported", "users.json");
      writeFileSync(input, docs.map((d) => JSON.stringify(d).replaceAll('":', '" : ')).join("\n") + "\n");

      const result = await runNode(IMPORT, ["--input", input, "--output", instance.dbPath]);
      assert.equal(result.status, 0, result.stdout + result.stderr);

      // Before starting: make one host idle past the limit, and add one stale and one fresh
      // ACME TXT record.
      withDb(instance.dbPath, (db) => {
        db.prepare("UPDATE hosts SET last_seen = ? WHERE hostname = 'idle'").run(now - 91 * DAY);
        db.prepare("INSERT INTO acme_txt (hostname, value, created) VALUES (?, ?, ?)").run("imported1", "stale", now - 2 * DAY);
        db.prepare("INSERT INTO acme_txt (hostname, value, created) VALUES (?, ?, ?)").run("imported2", "fresh", now - 60);
      });

      s = await ServerProcess.start(instance.configPath, REAL_EXPIRY_DELAY ? [] : ["--import", EXPIRY_SHIM]);
    });
    after(async () => {
      if (s?.alive) await s.stop("SIGKILL");
    });

    test("12. import tool: the server answers for imported hosts", async () => {
      assert.match(s.startedLine, / hosts=4$/);
      await assertA(s, `imported1.${BASE}`, "198.51.100.7");
      await assertA(s, `x.y.imported2.${BASE}`, "198.51.100.8", "tcp");
      await assertNxDomain(s, `noip.${BASE}`);
      // The imported key works over TLS.
      await assertOk(update(s, "imported1", certs.imported, "127.0.0.2"), "Update successful.");
      await assertA(s, `imported1.${BASE}`, "127.0.0.2");
    });

    test("6. idle expiry: the sweep drops the idle host, and /update brings it back", async () => {
      await s.waitFor(/^info expiry\.sweep droppedHosts=1 deletedTxt=1$/, {
        timeoutMs: REAL_EXPIRY_DELAY ? FIRST_SWEEP_DELAY_MS + 15_000 : 5000,
      });
      assert.ok(s.lines.includes("info expiry.dropped host=idle idleDays=90"));

      await assertNxDomain(s, `idle.${BASE}`);
      const row = hostRow(instance.dbPath, "idle");
      assert.ok(row, "the registration was deleted");
      assert.equal(row.ip, null);
      assert.equal(row.email, "idle@example.test");
      assert.equal(row.pubkey, opensslFingerprint(certs.idle));
      // The stale TXT record is gone; the fresh one, and the other hosts, are untouched.
      await assertTxt(s, "imported1", []);
      await assertTxt(s, "imported2", ["fresh"]);
      await assertA(s, `imported2.${BASE}`, "198.51.100.8");

      // The server comes back: its ping gets a reply, and its /update restores DNS.
      await assertPingReply(s, "idle");
      await assertOk(update(s, "idle", certs.idle), "Update successful.");
      await assertA(s, `idle.${BASE}`, "127.0.0.1");
      await assertPingSilent(s, "idle");
      assert.ok((hostRow(instance.dbPath, "idle")?.last_seen as number) >= now);
      assert.deepEqual(s.errors(), []);
    });
  });

  describe("shutdown with a client that never finishes its TLS handshake", () => {
    test("SIGTERM still exits with status 0, after the 5-second grace period", async () => {
      const instance = await makeInstance("stuck-client");
      const server = await ServerProcess.start(instance.configPath);
      const stuck = net.connect(server.ports.https, "127.0.0.1", () => stuck.write(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00])));
      stuck.on("error", () => {});
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const stopped = await server.stop("SIGTERM");
        assert.equal(stopped.code, 0);
        assert.ok(stopped.ms < 7000, `SIGTERM took ${Math.round(stopped.ms)} ms`);
      } finally {
        stuck.destroy();
      }
    });
  });

  describe("startup failure", () => {
    // Under systemd a process that cannot start should exit with an error status, so that the
    // failure is visible (systemctl status, OnFailure=) and it is restarted. Today main.ts's
    // uncaughtException handler also catches the rejected top-level await, so a startup error
    // is logged and the process carries on. These tests document that; see the report.

    /** Occupy a port on 127.0.0.1 (TCP or UDP) for the duration of `fn`. */
    async function withBusyPort<T>(kind: "tcp" | "udp", fn: (port: number) => Promise<T>): Promise<T> {
      if (kind === "tcp") {
        const blocker = net.createServer();
        await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
        try {
          return await fn((blocker.address() as net.AddressInfo).port);
        } finally {
          blocker.close();
        }
      }
      const blocker = dgram.createSocket("udp4");
      await new Promise<void>((resolve) => blocker.bind(0, "127.0.0.1", () => resolve()));
      try {
        return await fn(blocker.address().port);
      } finally {
        blocker.close();
      }
    }

    /** Start the server and wait up to 3 s for it to exit. */
    async function outcomeOf(server: ServerProcess): Promise<{ code: number | null } | "still running"> {
      const outcome = await Promise.race([
        server.closed,
        new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), 3000)),
      ]);
      if (outcome === "still running") await server.stop("SIGKILL");
      return outcome;
    }

    test(
      "HTTPS port in use: the process should exit with an error status",
      async () => {
        await withBusyPort("tcp", async (busyPort) => {
          const instance = await makeInstance("busy-https", { httpsPort: busyPort });
          const server = new ServerProcess(instance.configPath);
          const outcome = await outcomeOf(server);
          assert.notEqual(outcome, "still running", `still running 3 s after failing to bind:\n${server.output()}`);
          assert.notEqual((outcome as { code: number | null }).code, 0, server.output());
        });
      },
    );

    test(
      "DNS port in use: the process should exit with an error status",
      async () => {
        await withBusyPort("udp", async (busyPort) => {
          const instance = await makeInstance("busy-dns", { dnsPort: busyPort });
          const server = new ServerProcess(instance.configPath);
          const outcome = await outcomeOf(server);
          assert.notEqual(outcome, "still running", `still running 3 s after failing to bind:\n${server.output()}`);
          assert.notEqual((outcome as { code: number | null }).code, 0, `exited with status 0:\n${server.output()}`);
        });
      },
    );
  });
});
