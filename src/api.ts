// The HTTPS API that Sandstorm servers and the Sandstorm installer call, plus the plain-HTTP
// listener on port 80. Ported from legacy/sandcats/server/register.js and sandcats.js.
//
// In legacy, nginx terminated TLS and passed the client certificate's fingerprint and the
// client's address to Meteor in headers. Here Node terminates TLS itself, so both come
// straight from the connection and no header is ever trusted for them.
//
// Structure:
// - makeRequestHandler() turns a parsed request (ApiRequest) into a response (ApiResponse).
//   It holds all the endpoint logic and is tested directly.
// - startApiServers() owns the sockets: TLS, reading the body with limits, writing the
//   response, and turning unexpected exceptions into 500s.
//
// Every request is logged as one line: event (api.<endpoint>), hostname when there is one,
// client ip, status, and for failures a reason. Email addresses, recovery tokens and TXT
// values are never logged.

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingHttpHeaders } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";

import type { Config } from "./config.ts";
import { AUTOMATED_EMAIL_HEADERS, renderTemplate, type Mailer } from "./email.ts";
import type { Logger } from "./log.ts";
import type { Store } from "./store.ts";
import {
  describeErrors,
  generateRecoveryToken,
  RECOVERY_TOKEN_LIFETIME_SECONDS,
  RecoveryRateLimiter,
  recoveryTokenMatches,
  responseFromFormFailure,
  validateAcmeChallenge,
  validateRecover,
  validateRegister,
  validateSendRecoveryToken,
  validateUpdate,
  type ApiResponseBody,
  type FieldErrors,
  type Lookups,
  type RawForm,
} from "./validation.ts";

export interface ApiDeps {
  store: Store;
  config: Config;
  log: Logger;
  mailer: Mailer;
  /** Clock in Unix seconds, used for recovery-token expiry and rate limiting. */
  now?: () => number;
  /**
   * Overrides config.httpPort for the plain HTTP listener. In config, 0 means "no HTTP
   * listener"; here, 0 means "an ephemeral port", which is how tests get one.
   */
  httpPort?: number;
}

export interface ApiServers {
  httpsPort: number;
  /** 0 if the plain HTTP listener is disabled. */
  httpPort: number;
  /** Re-read the TLS certificate and key, e.g. after certbot renews them. */
  reloadCertificate(): void;
  close(): Promise<void>;
}

/** A request as the endpoint logic sees it. */
export interface ApiRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  headers: IncomingHttpHeaders;
  /** The raw request body (application/x-www-form-urlencoded). */
  body: string;
  /** SHA-1 fingerprint of the client certificate, 40 lowercase hex digits, or "" if none. */
  pubkey: string;
  /** The TCP peer address, with any "::ffff:" prefix removed. */
  clientIp: string;
  /** True on the plain HTTP listener, which also serves the ACME webroot. */
  plainHttp: boolean;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

/** Largest request body accepted. Real requests are well under 1 KiB. */
export const MAX_BODY_BYTES = 16 * 1024;
/** Bodies beyond this are not even drained; the connection is dropped. */
const MAX_DRAIN_BYTES = 1024 * 1024;
/** Time allowed for receiving a whole request, and idle time allowed on a connection. */
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 20_000;
const TLS_HANDSHAKE_TIMEOUT_MS = 20_000;

const RECOVERY_TOKEN_SUBJECT = "Recovering your domain name";
const RECOVERY_SUCCESS_SUBJECT = "You successfully recovered your domain name";

// --- Response helpers ----------------------------------------------------------------------

/**
 * Port of legacy finishResponse(). JSON with the (non-standard, but what clients have always
 * received) type text/json; or, if the client asked for exactly "Accept: text/plain", just
 * the `text` field, falling back to the whole JSON if there is none. The installer uses
 * text/plain and prints the body to the user.
 */
function finishResponse(status: number, data: ApiResponseBody, plainText: boolean): ApiResponse {
  if (plainText) {
    const body = data.text !== undefined ? data.text : JSON.stringify(data);
    return { status, headers: { "Content-Type": "text/plain" }, body };
  }
  return { status, headers: { "Content-Type": "text/json" }, body: JSON.stringify(data) };
}

function wantsPlainText(headers: IncomingHttpHeaders): boolean {
  return headers.accept === "text/plain";
}

function notFound(): ApiResponse {
  return { status: 404, headers: { "Content-Type": "text/plain" }, body: "Not found.\n" };
}

/** Body for unexpected server errors. */
function internalError(): ApiResponse {
  return finishResponse(500, { error: "Internal server error." }, false);
}

/** IPv4-mapped IPv6 addresses ("::ffff:1.2.3.4") are reported as plain IPv4. */
export function normalizeIp(address: string | undefined): string {
  if (!address) return "";
  return address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

/** "AB:CD:..." from Node's peer certificate to "abcd...". "" if there is no certificate. */
export function normalizeFingerprint(fingerprint: string | undefined): string {
  return (fingerprint ?? "").replace(/:/g, "").toLowerCase();
}

/** The hostname as it will appear in the log: normalized like the validator does, bounded. */
function hostnameForLog(fields: URLSearchParams): string | undefined {
  const raw = fields.get("rawHostname");
  if (raw === null) return undefined;
  return raw.trim().toLowerCase().slice(0, 64);
}

// --- Endpoint logic ------------------------------------------------------------------------

const ACME_WEBROOT_PREFIX = "/.well-known/acme-challenge/";

function isAcmeWebrootRequest(request: ApiRequest): boolean {
  return request.plainHttp && request.path.startsWith(ACME_WEBROOT_PREFIX);
}

/** Paths we serve, and the name each is logged under (as "api.<name>"). */
const EVENT_NAMES: Record<string, string> = {
  "/register": "register",
  "/update": "update",
  "/acme-challenge": "acme-challenge",
  "/sendrecoverytoken": "sendrecoverytoken",
  "/recover": "recover",
  "/getcertificate": "getcertificate",
  "/": "root",
  "/terms": "terms",
  "/privacy": "privacy",
};

function eventName(request: ApiRequest): string {
  if (Object.hasOwn(EVENT_NAMES, request.path)) return EVENT_NAMES[request.path]!;
  return isAcmeWebrootRequest(request) ? "acme-webroot" : "not-found";
}

/** The outcome of an endpoint, before it is logged. */
interface Outcome {
  response: ApiResponse;
  /** Set for every failure (and for successes worth a note). */
  reason?: string;
  /** Set when an error should be logged with its stack. */
  err?: unknown;
}

/**
 * Build the request handler. It keeps the recovery-token rate limiter, so make one per
 * process and share it between the HTTPS and HTTP listeners.
 */
export function makeRequestHandler(deps: ApiDeps): (request: ApiRequest) => Promise<ApiResponse> {
  const { store, config, log, mailer } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const rateLimiter = new RecoveryRateLimiter();
  const lookups: Lookups = {
    hostnameInUse: (hostname) => store.getHost(hostname) !== undefined,
    pubkeyInUse: (pubkey) => store.getHostByPubkey(pubkey) !== undefined,
  };

  function formFailure(errors: FieldErrors, plainText: boolean): Outcome {
    return {
      response: finishResponse(400, responseFromFormFailure(errors), plainText),
      reason: `invalid:${describeErrors(errors)}`,
    };
  }

  /** Legacy hostnameAndPubkeyMatch, plus the new `blocked` flag. */
  function checkAuthorized(hostname: string, pubkey: string, plainText: boolean): Outcome | null {
    const host = store.getHost(hostname);
    let reason: string | undefined;
    if (!host) reason = "not authorized: no such hostname";
    else if (host.pubkey !== pubkey) reason = "not authorized: wrong key";
    else if (host.blocked) reason = "not authorized: blocked";
    if (reason === undefined) return null;
    return { response: finishResponse(403, { error: "Not authorized." }, plainText), reason };
  }

  function doRegister(form: RawForm, plainText: boolean): Outcome {
    const { values, errors } = validateRegister(form, lookups);
    if (errors) return formFailure(errors, plainText);

    try {
      store.createHost({
        hostname: values.rawHostname,
        pubkey: values.pubkey,
        email: values.email,
        ip: values.ipAddress,
      });
    } catch (err) {
      // Lost a race with another writer (the admin tool, say) between validation and insert.
      // Report it the way validation would have.
      if (lookups.pubkeyInUse(values.pubkey)) {
        return formFailure({ pubkey: { keyFingerprintUnique: true } }, plainText);
      }
      if (lookups.hostnameInUse(values.rawHostname)) {
        return formFailure({ rawHostname: { hostnameUnused: true } }, plainText);
      }
      throw err;
    }
    return {
      response: finishResponse(200, { success: true, text: "Successfully registered!" }, plainText),
    };
  }

  function doUpdate(form: RawForm, plainText: boolean): Outcome {
    // /update is called by Sandstorm itself and, during recovery, by the installer, which
    // asks for text/plain.
    const { values, errors } = validateUpdate(form);
    if (errors) return formFailure(errors, plainText);

    const denied = checkAuthorized(values.rawHostname, values.pubkey, plainText);
    if (denied) return denied;

    store.setIp(values.rawHostname, values.ipAddress);
    return { response: finishResponse(200, { text: "Update successful." }, plainText) };
  }

  function doAcmeChallenge(form: RawForm): Outcome {
    // Only Sandstorm's acme-dns-01-sandcats module calls this, and legacy always answered
    // JSON here regardless of Accept.
    const plainText = false;
    const { values, errors } = validateAcmeChallenge(form);
    if (errors) return formFailure(errors, plainText);

    const denied = checkAuthorized(values.rawHostname, values.pubkey, plainText);
    if (denied) return denied;

    // With a value, add a TXT record alongside any existing ones: a certificate for both
    // host and *.host needs two challenges at once. Without, the client is cleaning up, but
    // it does so before its second challenge has been checked, so the records must stay up
    // for a while longer (see Store.retireTxt).
    let reason: string;
    if (values.value !== "") {
      store.addTxt(values.rawHostname, values.value);
      reason = "added";
    } else {
      store.retireTxt(values.rawHostname, config.txtClearGraceSeconds);
      reason = "cleared";
    }
    store.touch(values.rawHostname);
    return { response: finishResponse(200, { text: "Update successful." }, plainText), reason };
  }

  async function doSendRecoveryToken(form: RawForm, plainText: boolean): Promise<Outcome> {
    // Anyone may ask for a token to be mailed to the address on file for any hostname; the
    // rate limit keeps that from being used to flood someone's inbox.
    const { values, errors } = validateSendRecoveryToken(form);
    if (errors) return formFailure(errors, plainText);

    const hostname = values.rawHostname;
    const host = store.getHost(hostname);
    if (!host) {
      return {
        response: finishResponse(
          400,
          { text: "There is no such domain. You can register it!" },
          plainText,
        ),
        reason: "no such hostname",
      };
    }

    if (!rateLimiter.tryAcquire(hostname, now())) {
      // Legacy answers 200 here, and the installer then asks for the token; keep that.
      return {
        response: finishResponse(
          200,
          { text: "Too many attempts recently. Wait 15 minutes." },
          plainText,
        ),
        reason: "rate limited",
      };
    }

    const token = generateRecoveryToken();
    store.setRecoveryToken(hostname, token);
    try {
      const text = await renderTemplate(config, "recoveryTokenEmail.txt", {
        hostname,
        recoveryToken: token,
      });
      await mailer.send({
        to: host.email,
        subject: RECOVERY_TOKEN_SUBJECT,
        text,
        headers: { ...AUTOMATED_EMAIL_HEADERS },
      });
    } catch (err) {
      return {
        response: finishResponse(
          500,
          { text: "Sorry, we could not send the recovery email. Please try again later." },
          plainText,
        ),
        reason: "email failed",
        err,
      };
    }
    return {
      response: finishResponse(200, { text: "OK! Sent a recovery token to your email." }, plainText),
      reason: "sent",
    };
  }

  async function doRecover(form: RawForm, plainText: boolean): Promise<Outcome> {
    // Hand a hostname to a new key, given a token from /sendrecoverytoken. Kept separate from
    // /register and /update, as in legacy, so that no branch of those can be tricked into it.
    const { values, errors } = validateRecover(form, lookups);
    if (errors) return formFailure(errors, plainText);

    const hostname = values.rawHostname;
    const host = store.getHost(hostname);
    let reason: string | undefined;
    if (!host) {
      reason = "no such hostname";
    } else if (host.recoveryToken === null || host.recoveryTime === null) {
      reason = "no token issued";
    } else if (now() - host.recoveryTime > RECOVERY_TOKEN_LIFETIME_SECONDS) {
      reason = "expired token";
    } else if (!recoveryTokenMatches(host.recoveryToken, values.recoveryToken)) {
      reason = "wrong token";
    }
    if (!host || reason !== undefined) {
      return { response: finishResponse(400, { text: "Bad recovery token." }, plainText), reason };
    }

    try {
      store.completeRecovery(hostname, values.pubkey);
    } catch (err) {
      // The key was registered elsewhere between validation and now.
      if (lookups.pubkeyInUse(values.pubkey)) {
        return formFailure({ pubkey: { keyFingerprintUnique: true } }, plainText);
      }
      throw err;
    }

    // Tell the owner. The recovery has already happened, so a failure here is only logged.
    let mailError: unknown;
    try {
      const text = await renderTemplate(config, "recoverySuccessfulEmail.txt", { hostname });
      await mailer.send({
        to: host.email,
        subject: RECOVERY_SUCCESS_SUBJECT,
        text,
        headers: { ...AUTOMATED_EMAIL_HEADERS },
      });
    } catch (err) {
      mailError = err;
    }
    return {
      response: finishResponse(
        200,
        { text: "OK! You have recovered your domain. Next we will update your IP address." },
        plainText,
      ),
      reason: mailError === undefined ? "recovered" : "recovered; confirmation email failed",
      err: mailError,
    };
  }

  async function serveStatic(fileName: string): Promise<Outcome> {
    const body = await readFile(join(config.staticDir, fileName));
    return { response: { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" }, body } };
  }

  /** certbot's webroot method: <acmeWebroot>/.well-known/acme-challenge/<token>. */
  async function serveAcmeWebroot(token: string, method: string): Promise<Outcome> {
    // The token charset is that of RFC 8555 tokens (base64url). It also guarantees the name
    // has no "/" or "..", so the path cannot leave the directory.
    if (!config.acmeWebroot || !/^[A-Za-z0-9_-]+$/.test(token)) {
      return { response: notFound(), reason: "bad token or no webroot" };
    }
    if (method !== "GET" && method !== "HEAD") {
      return { response: notFound(), reason: "method" };
    }
    try {
      const body = await readFile(join(config.acmeWebroot, ".well-known", "acme-challenge", token));
      return { response: { status: 200, headers: { "Content-Type": "text/plain" }, body } };
    } catch {
      return { response: notFound(), reason: "no such token" };
    }
  }

  /** Common to every API endpoint: legacy antiCsrf(). */
  function antiCsrf(request: ApiRequest): Outcome | null {
    // Legacy ran both checks and could write two responses; we send the first that applies.
    if (request.method !== "POST") {
      return { response: finishResponse(403, { text: "Must POST." }, false), reason: "not POST" };
    }
    if (request.headers["x-sand"] !== "cats") {
      return {
        response: finishResponse(
          403,
          { text: "Your client is misconfigured. You need X-Sand: cats" },
          false,
        ),
        reason: "no X-Sand header",
      };
    }
    return null;
  }

  async function dispatch(request: ApiRequest, form: RawForm): Promise<Outcome> {
    const plainText = wantsPlainText(request.headers);
    switch (request.path) {
      case "/register":
        return antiCsrf(request) ?? doRegister(form, plainText);
      case "/update":
        return antiCsrf(request) ?? doUpdate(form, plainText);
      case "/acme-challenge":
        return antiCsrf(request) ?? doAcmeChallenge(form);
      case "/sendrecoverytoken":
        return antiCsrf(request) ?? (await doSendRecoveryToken(form, plainText));
      case "/recover":
        return antiCsrf(request) ?? (await doRecover(form, plainText));
      case "/getcertificate":
        // Legacy answered this before any other check, with any method, always in JSON.
        return {
          response: finishResponse(
            410,
            {
              error:
                "Sandcats no longer issues TLS certificates. Please update to " +
                "the latest version of Sandstorm and enable Let's Encrypt instead.",
            },
            false,
          ),
          reason: "gone",
        };
      case "/":
        return { response: { status: 302, headers: { Location: config.docsUrl }, body: "" } };
      case "/terms":
        return serveStatic("terms.html");
      case "/privacy":
        return serveStatic("privacy.html");
    }
    if (isAcmeWebrootRequest(request)) {
      return serveAcmeWebroot(request.path.slice(ACME_WEBROOT_PREFIX.length), request.method);
    }
    return { response: notFound(), reason: "no such path" };
  }

  return async (request) => {
    const fields = new URLSearchParams(request.body);
    const form: RawForm = { fields, pubkey: request.pubkey, ipAddress: request.clientIp };

    const name = eventName(request);
    let outcome: Outcome;
    try {
      outcome = await dispatch(request, form);
    } catch (err) {
      outcome = { response: internalError(), reason: "exception", err };
    }

    const logFields: Record<string, unknown> = {};
    const hostname = hostnameForLog(fields);
    if (hostname !== undefined) logFields.hostname = hostname;
    logFields.ip = request.clientIp;
    if (name === "not-found") logFields.path = request.path.slice(0, 100);
    logFields.status = outcome.response.status;
    if (outcome.reason !== undefined) logFields.reason = outcome.reason;
    if (outcome.err !== undefined) logFields.err = outcome.err;
    if (outcome.response.status >= 500 || outcome.err !== undefined) {
      log.error(`api.${name}`, logFields);
    } else {
      log.info(`api.${name}`, logFields);
    }
    return outcome.response;
  };
}

// --- Sockets -------------------------------------------------------------------------------

type Handler = (request: ApiRequest) => Promise<ApiResponse>;

function writeResponse(res: ServerResponse, response: ApiResponse): void {
  res.writeHead(response.status, response.headers);
  res.end(response.body);
}

/**
 * Read the body (up to MAX_BODY_BYTES), call the handler, and write its response. Never
 * throws or rejects: any failure becomes a 500 or a dropped connection.
 */
function serveHttp(
  handler: Handler,
  log: Logger,
  plainHttp: boolean,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const clientIp = normalizeIp(req.socket.remoteAddress);
  let pubkey = "";
  if (!plainHttp) {
    // With requestCert and rejectUnauthorized: false, any certificate is accepted: self-signed,
    // expired, not yet valid. Its fingerprint is the client's identity; nothing else about it
    // matters. Without a certificate getPeerCertificate() returns an empty object.
    const cert = (req.socket as TLSSocket).getPeerCertificate();
    pubkey = normalizeFingerprint(cert?.fingerprint);
  }

  const tooLarge = (): void => {
    log.info("api.request", { ip: clientIp, status: 413, reason: "body too large" });
    if (!res.headersSent) {
      res.writeHead(413, { "Content-Type": "text/json", Connection: "close" });
      res.end(JSON.stringify({ text: "Request body too large." }));
    }
  };

  const declaredLength = Number(req.headers["content-length"] ?? 0);
  const chunks: Buffer[] = [];
  let received = 0;
  let overLimit = declaredLength > MAX_BODY_BYTES;

  req.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > MAX_DRAIN_BYTES) {
      req.destroy();
      return;
    }
    if (received > MAX_BODY_BYTES) overLimit = true;
    // Over the limit we keep reading and discarding until the end, so that the client is
    // reading its response when we close, rather than getting a reset mid-upload.
    if (!overLimit) chunks.push(chunk);
  });
  req.on("error", () => {
    // Aborted by the client, or destroyed above. Nothing to answer.
  });
  req.on("end", () => {
    if (overLimit) {
      tooLarge();
      return;
    }
    const request: ApiRequest = {
      method: req.method ?? "",
      path: (req.url ?? "").split("?")[0] ?? "",
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
      pubkey,
      clientIp,
      plainHttp,
    };
    handler(request).then(
      (response) => writeResponse(res, response),
      (err: unknown) => {
        // makeRequestHandler catches everything; this is a last resort.
        log.error("api.request", { ip: clientIp, status: 500, err });
        if (!res.headersSent) writeResponse(res, internalError());
      },
    );
  });
}

function listen(server: HttpServer | HttpsServer, port: number, address: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, address, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: HttpServer | HttpsServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // close() waits for keep-alive connections; idle ones can go now.
    server.closeIdleConnections();
  });
}

const SERVER_OPTIONS = {
  requestTimeout: REQUEST_TIMEOUT_MS,
  headersTimeout: HEADERS_TIMEOUT_MS,
};

export async function startApiServers(deps: ApiDeps): Promise<ApiServers> {
  const { config, log } = deps;
  const handler = makeRequestHandler(deps);

  const httpsServer = createHttpsServer(
    {
      ...SERVER_OPTIONS,
      key: readFileSync(config.tlsKeyPath),
      cert: readFileSync(config.tlsCertPath),
      // Ask for a client certificate but accept any; see serveHttp().
      requestCert: true,
      rejectUnauthorized: false,
      handshakeTimeout: TLS_HANDSHAKE_TIMEOUT_MS,
    },
    (req, res) => serveHttp(handler, log, false, req, res),
  );
  httpsServer.setTimeout(REQUEST_TIMEOUT_MS);
  httpsServer.on("tlsClientError", (err: NodeJS.ErrnoException, socket: TLSSocket) => {
    log.info("api.tls-error", {
      ip: normalizeIp(socket.remoteAddress),
      code: err.code ?? "",
      reason: err.message.slice(0, 200),
    });
  });

  const httpPort = deps.httpPort ?? config.httpPort;
  const httpEnabled = deps.httpPort !== undefined || config.httpPort !== 0;
  const httpServer = httpEnabled
    ? createHttpServer(SERVER_OPTIONS, (req, res) => serveHttp(handler, log, true, req, res))
    : null;
  httpServer?.setTimeout(REQUEST_TIMEOUT_MS);

  const boundHttpsPort = await listen(httpsServer, config.httpsPort, config.bindAddress);
  let boundHttpPort = 0;
  if (httpServer) {
    try {
      boundHttpPort = await listen(httpServer, httpPort, config.bindAddress);
    } catch (err) {
      await closeServer(httpsServer);
      throw err;
    }
  }

  return {
    httpsPort: boundHttpsPort,
    httpPort: boundHttpPort,

    reloadCertificate() {
      try {
        httpsServer.setSecureContext({
          key: readFileSync(config.tlsKeyPath),
          cert: readFileSync(config.tlsCertPath),
        });
        log.info("api.certificate-reloaded");
      } catch (err) {
        // Keep serving with the old certificate rather than none.
        log.error("api.certificate-reload-failed", { err });
      }
    },

    async close() {
      await Promise.all([closeServer(httpsServer), httpServer ? closeServer(httpServer) : undefined]);
    },
  };
}
