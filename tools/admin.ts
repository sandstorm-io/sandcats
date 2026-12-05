// Administration tool. Operates directly on the live database file; the server keeps no copy
// of the data in memory, so every change takes effect on the server's next query.
//
// Run `node tools/admin.ts --help` for usage. deploy/OPERATIONS.md has worked examples.
//
// Exit status: 0 on success, 1 on an error (host not found, invalid value, `delete` without
// --yes), 2 on a usage error (unknown command or option, wrong number of arguments).

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { loadConfig } from "../src/config.ts";
import { Store, type AdminLogEntry, type Host } from "../src/store.ts";

const DEFAULT_CONFIG_PATH = "/etc/sandcats/config.json";
/** Used to predict when a host will be dropped if the config file is not read (--db given). */
const DEFAULT_IDLE_DAYS = 90;
const DAY = 24 * 60 * 60;

const HOSTNAME_RE = /^[0-9a-z-]{1,20}$/;
const PUBKEY_RE = /^[0-9a-f]{40}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const IPV4_RE = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/;

export const USAGE = `\
Usage: node tools/admin.ts [--db PATH | --config PATH] [--json] COMMAND [ARGS]

Commands:
  show HOSTNAME                     registration, TXT records and recent admin log
  find --email ADDR | --ip ADDR | --pubkey HEX
                                    list matching registrations, one per line:
                                    hostname, ip, last seen, blocked (tab-separated)
  set-email HOSTNAME ADDR           change the email address on file
  clear-ip HOSTNAME                 remove the IP and TXT records (a running server
                                    puts its IP back within a minute; see block)
  block HOSTNAME                    clear-ip, and refuse updates until unblocked
  unblock HOSTNAME                  allow updates again (the IP returns on the next ping)
  delete HOSTNAME --yes             remove the registration, freeing the name
  stats                             counts of registered, live, dropped, blocked hosts
  log [--limit N]                   recent admin log entries (default 20)

Options:
  --db PATH        database file (else $SANDCATS_DB, else dbPath from the config file)
  --config PATH    config file (else $SANDCATS_CONFIG, else ${DEFAULT_CONFIG_PATH})
  --json           machine-readable output
  --note TEXT      with a command that changes data: recorded in the admin log
  --yes            confirm delete

Every command that changes data writes a row to the admin_log table.
Exit status: 0 ok, 1 error (e.g. no such host), 2 bad usage.

Examples:
  node tools/admin.ts show alice
  node tools/admin.ts find --email alice@example.com
  node tools/admin.ts set-email alice new@example.com --note "request by email 2027-01-02"
  node tools/admin.ts block alice --note "owner asked to stop publishing the address"
  node tools/admin.ts delete alice --yes --note "owner released the name"
  node tools/admin.ts --json stats`;

/** Option names each command accepts, besides --db, --config, --json and --help. */
const COMMAND_OPTIONS: Record<string, string[]> = {
  show: [],
  find: ["email", "ip", "pubkey"],
  "set-email": ["note"],
  "clear-ip": ["note"],
  block: ["note"],
  unblock: ["note"],
  delete: ["yes", "note"],
  stats: [],
  log: ["limit"],
};

/** Number of positional arguments after the command name. */
const COMMAND_ARITY: Record<string, number> = {
  show: 1,
  find: 0,
  "set-email": 2,
  "clear-ip": 1,
  block: 1,
  unblock: 1,
  delete: 1,
  stats: 0,
  log: 0,
};

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

/** An error to report to the user, with the exit status to use. */
class AdminError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

// --- Formatting ------------------------------------------------------------------------------

function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.000Z$/, "Z");
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** "N days ago", or hours/minutes when under a day. */
function age(seconds: number, now: number): string {
  const elapsed = now - seconds;
  if (elapsed < 0) return "in the future";
  if (elapsed < 3600) return `${plural(Math.floor(elapsed / 60), "minute")} ago`;
  if (elapsed < DAY) return `${plural(Math.floor(elapsed / 3600), "hour")} ago`;
  return `${plural(Math.floor(elapsed / DAY), "day")} ago`;
}

function ipText(ip: string | null): string {
  return ip ?? "(none)";
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

// --- Validation ------------------------------------------------------------------------------

function parseHostname(raw: string): string {
  const hostname = raw.toLowerCase();
  if (!HOSTNAME_RE.test(hostname)) {
    throw new AdminError(`invalid hostname ${JSON.stringify(raw)}: expected 1-20 of [0-9a-z-]`);
  }
  return hostname;
}

function parseEmail(raw: string): string {
  if (!EMAIL_RE.test(raw)) throw new AdminError(`invalid email address ${JSON.stringify(raw)}`);
  return raw;
}

function parseIp(raw: string): string {
  if (!IPV4_RE.test(raw)) throw new AdminError(`invalid IPv4 address ${JSON.stringify(raw)}`);
  return raw;
}

/** Accepts upper or lower case, with or without colons (as openssl prints fingerprints). */
function parsePubkey(raw: string): string {
  const pubkey = raw.toLowerCase().replaceAll(":", "");
  if (!PUBKEY_RE.test(pubkey)) {
    throw new AdminError(`invalid pubkey ${JSON.stringify(raw)}: expected 40 hex characters`);
  }
  return pubkey;
}

// --- Database helpers ------------------------------------------------------------------------

interface TxtRecord {
  value: string;
  created: number;
}

function getTxtRecords(store: Store, hostname: string): TxtRecord[] {
  const rows = store.db
    .prepare("SELECT value, created FROM acme_txt WHERE hostname = ? ORDER BY rowid")
    .all(hostname) as { value: string; created: number }[];
  return rows.map((row) => ({ value: row.value, created: row.created }));
}

function getAdminLogForHost(store: Store, hostname: string, limit: number): AdminLogEntry[] {
  const rows = store.db
    .prepare("SELECT time, command, hostname, detail FROM admin_log WHERE hostname = ? ORDER BY rowid DESC LIMIT ?")
    .all(hostname, limit) as { time: number; command: string; hostname: string | null; detail: string }[];
  return rows.map((row) => ({ time: row.time, command: row.command, hostname: row.hostname, detail: row.detail }));
}

/**
 * Clear IP and TXT records. Store.clearIp() does the same but opens its own transaction, and
 * the callers here need it inside a larger one (together with the admin_log row).
 */
function clearIpInTransaction(store: Store, hostname: string): void {
  store.db.prepare("UPDATE hosts SET ip = NULL WHERE hostname = ?").run(hostname);
  store.clearTxt(hostname);
}

function requireHost(store: Store, hostname: string): Host {
  const host = store.getHost(hostname);
  if (!host) throw new AdminError(`no registration for hostname "${hostname}"`);
  return host;
}

/** Where the database is, and the idle limit to use when predicting expiry. */
function resolveDatabase(
  values: { db?: string; config?: string },
  env: Record<string, string | undefined>,
): { dbPath: string; idleDays: number } {
  let dbPath = values.db ?? env.SANDCATS_DB;
  let idleDays = DEFAULT_IDLE_DAYS;
  if (dbPath === undefined || dbPath === "") {
    const configPath = values.config ?? env.SANDCATS_CONFIG ?? DEFAULT_CONFIG_PATH;
    if (!existsSync(configPath)) {
      throw new AdminError(
        `config file ${configPath} not found; pass --db PATH, set SANDCATS_DB, or pass --config PATH`,
      );
    }
    let config;
    try {
      config = loadConfig(configPath);
    } catch (err) {
      throw new AdminError(`cannot read config file ${configPath}: ${(err as Error).message}`);
    }
    dbPath = config.dbPath;
    idleDays = config.idleDays;
  }
  // Opening a missing path would silently create an empty database.
  if (!existsSync(dbPath)) throw new AdminError(`database file ${dbPath} does not exist`);
  return { dbPath, idleDays };
}

// --- Commands --------------------------------------------------------------------------------

interface Context {
  store: Store;
  io: Io;
  json: boolean;
  now: number;
  idleDays: number;
  note: string | undefined;
}

function withNote(detail: string, note: string | undefined): string {
  return note === undefined ? detail : `${detail}; note: ${note}`;
}

/** Report the outcome of a command that may change data. */
function reportChange(ctx: Context, command: string, hostname: string, changed: boolean, message: string): void {
  if (ctx.json) {
    ctx.io.out(JSON.stringify({ ok: true, command, hostname, changed, message }));
  } else {
    ctx.io.out(message);
  }
}

function cmdShow(ctx: Context, hostname: string): void {
  const { store, io, now } = ctx;
  const host = requireHost(store, hostname);
  const txt = getTxtRecords(store, hostname);
  const log = getAdminLogForHost(store, hostname, 20);
  const dropTime = host.lastSeen + ctx.idleDays * DAY;

  if (ctx.json) {
    io.out(
      JSON.stringify({
        hostname: host.hostname,
        pubkey: host.pubkey,
        email: host.email,
        ip: host.ip,
        blocked: host.blocked,
        lastSeen: host.lastSeen,
        lastSeenIso: isoTime(host.lastSeen),
        secondsSinceSeen: now - host.lastSeen,
        dropTime: host.ip !== null ? dropTime : null,
        recoveryPending: host.recoveryToken !== null,
        recoveryTime: host.recoveryToken !== null ? host.recoveryTime : null,
        txt: txt.map((t) => ({ value: t.value, created: t.created, createdIso: isoTime(t.created) })),
        adminLog: log.map((e) => ({ ...e, timeIso: isoTime(e.time) })),
      }),
    );
    return;
  }

  io.out(`hostname:   ${host.hostname}`);
  io.out(`pubkey:     ${host.pubkey}`);
  io.out(`email:      ${host.email}`);
  io.out(`ip:         ${ipText(host.ip)}`);
  io.out(`blocked:    ${yesNo(host.blocked)}`);
  io.out(`last seen:  ${isoTime(host.lastSeen)} (${age(host.lastSeen, now)})`);
  if (host.blocked) {
    io.out("status:     blocked: no DNS records are served and updates are refused");
  } else if (host.ip === null) {
    io.out("status:     no IP, so no DNS records (dropped as idle, cleared by an admin, or never set);");
    io.out("            the owner's server restores it automatically when it next pings");
  } else if (dropTime <= now) {
    io.out(`status:     past the ${ctx.idleDays}-day idle limit; the next hourly sweep drops the IP`);
  } else {
    io.out(`status:     live; IP is dropped at ${isoTime(dropTime)} unless seen again (${ctx.idleDays}-day idle limit)`);
  }
  if (host.recoveryToken !== null && host.recoveryTime !== null) {
    io.out(`recovery:   token pending, issued ${isoTime(host.recoveryTime)} (${age(host.recoveryTime, now)}; valid for 15 minutes)`);
  } else {
    io.out("recovery:   none pending");
  }
  if (txt.length === 0) {
    io.out("txt:        (none)");
  } else {
    for (const [i, t] of txt.entries()) {
      io.out(`${i === 0 ? "txt:       " : "           "} ${JSON.stringify(t.value)} (created ${isoTime(t.created)})`);
    }
  }
  if (log.length === 0) {
    io.out("admin log:  (none)");
  } else {
    io.out("admin log (newest first):");
    for (const e of log) io.out(`  ${isoTime(e.time)}  ${e.command}  ${e.detail}`);
  }
}

function cmdFind(ctx: Context, values: { email?: string; ip?: string; pubkey?: string }): void {
  const given = (["email", "ip", "pubkey"] as const).filter((k) => values[k] !== undefined);
  if (given.length !== 1) {
    throw new AdminError("find needs exactly one of --email, --ip, --pubkey", 2);
  }
  let hosts: Host[];
  if (values.email !== undefined) hosts = ctx.store.findHosts({ email: parseEmail(values.email) });
  else if (values.ip !== undefined) hosts = ctx.store.findHosts({ ip: parseIp(values.ip) });
  else hosts = ctx.store.findHosts({ pubkey: parsePubkey(values.pubkey!) });

  if (ctx.json) {
    ctx.io.out(
      JSON.stringify(
        hosts.map((h) => ({
          hostname: h.hostname,
          ip: h.ip,
          lastSeen: h.lastSeen,
          lastSeenIso: isoTime(h.lastSeen),
          blocked: h.blocked,
        })),
      ),
    );
    return;
  }
  for (const h of hosts) {
    ctx.io.out(`${h.hostname}\t${ipText(h.ip)}\t${isoTime(h.lastSeen)}\tblocked=${yesNo(h.blocked)}`);
  }
  if (hosts.length === 0) ctx.io.err("no matching registrations");
}

function cmdSetEmail(ctx: Context, hostname: string, rawEmail: string): void {
  const email = parseEmail(rawEmail);
  const { store } = ctx;
  const host = requireHost(store, hostname);
  if (host.email === email) {
    reportChange(ctx, "set-email", hostname, false, `${hostname}: email is already ${email}; nothing changed`);
    return;
  }
  const detail = withNote(`email: ${host.email} -> ${email}`, ctx.note);
  store.transaction(() => {
    store.setEmail(hostname, email);
    store.logAdmin("set-email", hostname, detail);
  });
  reportChange(ctx, "set-email", hostname, true, `${hostname}: email changed from ${host.email} to ${email}`);
}

function cmdClearIp(ctx: Context, hostname: string): void {
  const { store, io } = ctx;
  const host = requireHost(store, hostname);
  const txtCount = getTxtRecords(store, hostname).length;
  if (host.ip === null && txtCount === 0) {
    reportChange(ctx, "clear-ip", hostname, false, `${hostname}: has no IP or TXT records; nothing changed`);
  } else {
    const detail = withNote(`ip: ${ipText(host.ip)} -> (none); txt records deleted: ${txtCount}`, ctx.note);
    store.transaction(() => {
      clearIpInTransaction(store, hostname);
      store.logAdmin("clear-ip", hostname, detail);
    });
    reportChange(
      ctx,
      "clear-ip",
      hostname,
      true,
      `${hostname}: IP ${ipText(host.ip)} removed, ${plural(txtCount, "TXT record")} deleted`,
    );
  }
  if (!host.blocked) {
    io.err(
      `warning: if ${hostname}'s server is still running, it will publish its address again within ` +
        `a minute. To prevent that, use: block ${hostname}`,
    );
  }
}

function cmdBlock(ctx: Context, hostname: string): void {
  const { store } = ctx;
  const host = requireHost(store, hostname);
  const txtCount = getTxtRecords(store, hostname).length;
  if (host.blocked && host.ip === null && txtCount === 0) {
    reportChange(ctx, "block", hostname, false, `${hostname}: already blocked; nothing changed`);
    return;
  }
  const detail = withNote(
    `blocked: ${yesNo(host.blocked)} -> yes; ip: ${ipText(host.ip)} -> (none); txt records deleted: ${txtCount}`,
    ctx.note,
  );
  store.transaction(() => {
    store.setBlocked(hostname, true);
    clearIpInTransaction(store, hostname);
    store.logAdmin("block", hostname, detail);
  });
  reportChange(
    ctx,
    "block",
    hostname,
    true,
    `${hostname}: blocked; IP ${ipText(host.ip)} removed, ${plural(txtCount, "TXT record")} deleted`,
  );
}

function cmdUnblock(ctx: Context, hostname: string): void {
  const { store } = ctx;
  const host = requireHost(store, hostname);
  if (!host.blocked) {
    reportChange(ctx, "unblock", hostname, false, `${hostname}: not blocked; nothing changed`);
    return;
  }
  const detail = withNote("blocked: yes -> no", ctx.note);
  store.transaction(() => {
    store.setBlocked(hostname, false);
    store.logAdmin("unblock", hostname, detail);
  });
  reportChange(
    ctx,
    "unblock",
    hostname,
    true,
    `${hostname}: unblocked; it has no IP until its server next pings and updates`,
  );
}

function cmdDelete(ctx: Context, hostname: string, yes: boolean): void {
  const { store, io } = ctx;
  const host = requireHost(store, hostname);
  const txtCount = getTxtRecords(store, hostname).length;
  const description =
    `pubkey=${host.pubkey} email=${host.email} ip=${ipText(host.ip)} blocked=${yesNo(host.blocked)} ` +
    `last_seen=${isoTime(host.lastSeen)} txt_records=${txtCount}`;
  if (!yes) {
    io.out(`would delete registration ${hostname}: ${description}`);
    throw new AdminError("not deleted: re-run with --yes to delete");
  }
  const detail = withNote(`deleted: ${description}`, ctx.note);
  store.transaction(() => {
    // TXT records go with it (ON DELETE CASCADE).
    store.deleteHost(hostname);
    store.logAdmin("delete", hostname, detail);
  });
  reportChange(ctx, "delete", hostname, true, `${hostname}: registration deleted; the name is free`);
}

function cmdStats(ctx: Context): void {
  const s = ctx.store.stats();
  if (ctx.json) {
    ctx.io.out(JSON.stringify(s));
    return;
  }
  ctx.io.out(`registered:     ${s.registered}`);
  ctx.io.out(`live:           ${s.live}  (have an IP and are not blocked)`);
  ctx.io.out(`dropped:        ${s.dropped}  (no IP)`);
  ctx.io.out(`blocked:        ${s.blocked}`);
  ctx.io.out(`seen last day:  ${s.seenLastDay}`);
  ctx.io.out(`txt records:    ${s.txtRecords}`);
}

function cmdLog(ctx: Context, rawLimit: string | undefined): void {
  let limit = 20;
  if (rawLimit !== undefined) {
    if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new AdminError(`invalid --limit ${JSON.stringify(rawLimit)}`);
    limit = Number(rawLimit);
  }
  const entries = ctx.store.getAdminLog(limit);
  if (ctx.json) {
    ctx.io.out(JSON.stringify(entries.map((e) => ({ ...e, timeIso: isoTime(e.time) }))));
    return;
  }
  for (const e of entries) {
    ctx.io.out(`${isoTime(e.time)}\t${e.command}\t${e.hostname ?? "-"}\t${e.detail}`);
  }
  if (entries.length === 0) ctx.io.err("admin log is empty");
}

// --- Entry point -----------------------------------------------------------------------------

/**
 * Run one admin command. Returns the exit status.
 * @param now Clock in Unix seconds; replaceable in tests.
 */
export function runAdmin(
  argv: string[],
  env: Record<string, string | undefined>,
  io: Io,
  now: () => number = () => Math.floor(Date.now() / 1000),
): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        db: { type: "string" },
        config: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        email: { type: "string" },
        ip: { type: "string" },
        pubkey: { type: "string" },
        note: { type: "string" },
        yes: { type: "boolean", default: false },
        limit: { type: "string" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    io.err(`error: ${(err as Error).message}`);
    io.err("Run with --help for usage.");
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.help) {
    io.out(USAGE);
    return 0;
  }

  const [command, ...args] = positionals;
  if (command === undefined) {
    io.err(USAGE);
    return 2;
  }

  let store: Store | undefined;
  try {
    const allowed = COMMAND_OPTIONS[command];
    if (allowed === undefined) throw new AdminError(`unknown command "${command}"`, 2);
    for (const name of ["email", "ip", "pubkey", "note", "yes", "limit"] as const) {
      const value = values[name];
      if (value !== undefined && value !== false && !allowed.includes(name)) {
        throw new AdminError(`--${name} does not apply to ${command}`, 2);
      }
    }
    if (args.length !== COMMAND_ARITY[command]) {
      throw new AdminError(`${command} takes ${plural(COMMAND_ARITY[command]!, "argument")}, got ${args.length}`, 2);
    }

    // Validate arguments before touching the database.
    const hostname = args[0] === undefined ? "" : parseHostname(args[0]);

    const { dbPath, idleDays } = resolveDatabase(values, env);
    store = new Store(dbPath, now);
    const ctx: Context = { store, io, json: values.json, now: now(), idleDays, note: values.note };

    switch (command) {
      case "show":
        cmdShow(ctx, hostname);
        break;
      case "find":
        cmdFind(ctx, values);
        break;
      case "set-email":
        cmdSetEmail(ctx, hostname, args[1]!);
        break;
      case "clear-ip":
        cmdClearIp(ctx, hostname);
        break;
      case "block":
        cmdBlock(ctx, hostname);
        break;
      case "unblock":
        cmdUnblock(ctx, hostname);
        break;
      case "delete":
        cmdDelete(ctx, hostname, values.yes);
        break;
      case "stats":
        cmdStats(ctx);
        break;
      case "log":
        cmdLog(ctx, values.limit);
        break;
    }
    return 0;
  } catch (err) {
    if (err instanceof AdminError) {
      io.err(`error: ${err.message}`);
      if (err.exitCode === 2) io.err("Run with --help for usage.");
      return err.exitCode;
    }
    io.err(`error: ${(err as Error).stack ?? String(err)}`);
    return 1;
  } finally {
    store?.close();
  }
}

if (import.meta.main) {
  process.exitCode = runAdmin(process.argv.slice(2), process.env, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
