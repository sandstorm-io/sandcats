// All persistent state, in one SQLite file.
//
// The database is the only copy of the state: nothing is cached in this process, so a change
// made by another process (the admin tool, or the sqlite3 shell) is seen by the next query.
// Every lookup the hot paths need is a primary-key or unique-index lookup.

import { DatabaseSync, type StatementSync } from "node:sqlite";

export interface Host {
  hostname: string;
  /** SHA-1 fingerprint of the owner's client certificate: 40 lowercase hex characters. */
  pubkey: string;
  email: string;
  /** IPv4 address in DNS, or null if never set or dropped for inactivity. */
  ip: string | null;
  /** Unix seconds of the last evidence that the owner's server is running. */
  lastSeen: number;
  /** Set by an administrator: no DNS records are served and updates are refused. */
  blocked: boolean;
  recoveryToken: string | null;
  /** Unix seconds when recoveryToken was issued. */
  recoveryTime: number | null;
}

export interface AdminLogEntry {
  time: number;
  command: string;
  hostname: string | null;
  detail: string;
}

export interface Stats {
  registered: number;
  /** Hosts that currently have an IP and are not blocked. */
  live: number;
  /** Hosts with no IP. */
  dropped: number;
  blocked: number;
  seenLastDay: number;
  txtRecords: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hosts (
  hostname       TEXT PRIMARY KEY,
  pubkey         TEXT NOT NULL UNIQUE,
  email          TEXT NOT NULL,
  ip             TEXT,
  last_seen      INTEGER NOT NULL,
  blocked        INTEGER NOT NULL DEFAULT 0,
  recovery_token TEXT,
  recovery_time  INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS hosts_last_seen ON hosts (last_seen) WHERE ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS hosts_email ON hosts (email);
CREATE INDEX IF NOT EXISTS hosts_ip ON hosts (ip);

CREATE TABLE IF NOT EXISTS acme_txt (
  hostname TEXT NOT NULL REFERENCES hosts (hostname) ON DELETE CASCADE,
  value    TEXT NOT NULL,
  created  INTEGER NOT NULL,
  remove_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS acme_txt_hostname ON acme_txt (hostname);

CREATE TABLE IF NOT EXISTS admin_log (
  time     INTEGER NOT NULL,
  command  TEXT NOT NULL,
  hostname TEXT,
  detail   TEXT NOT NULL
) STRICT;
`;

/** last_seen is only rewritten when it is at least this stale, to avoid a write per ping. */
export const TOUCH_INTERVAL_SECONDS = 3600;

type Row = Record<string, string | number | null>;

function toHost(row: Row): Host {
  return {
    hostname: row.hostname as string,
    pubkey: row.pubkey as string,
    email: row.email as string,
    ip: row.ip as string | null,
    lastSeen: row.last_seen as number,
    blocked: row.blocked !== 0,
    recoveryToken: row.recovery_token as string | null,
    recoveryTime: row.recovery_time as number | null,
  };
}

export class Store {
  readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly statements = new Map<string, StatementSync>();

  /**
   * @param path Database file, or ":memory:".
   * @param now Clock returning Unix seconds; replaceable in tests.
   */
  constructor(path: string, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.now = now;
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    // Databases created before remove_at existed.
    const columns = this.db.prepare("PRAGMA table_info(acme_txt)").all() as Row[];
    if (!columns.some((column) => column.name === "remove_at")) {
      this.db.exec("ALTER TABLE acme_txt ADD COLUMN remove_at INTEGER");
    }
  }

  close(): void {
    this.db.close();
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  /** Run `fn` in a transaction, rolling back if it throws. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // --- Lookups -----------------------------------------------------------------------------

  getHost(hostname: string): Host | undefined {
    const row = this.sql("SELECT * FROM hosts WHERE hostname = ?").get(hostname) as Row | undefined;
    return row && toHost(row);
  }

  getHostByPubkey(pubkey: string): Host | undefined {
    const row = this.sql("SELECT * FROM hosts WHERE pubkey = ?").get(pubkey) as Row | undefined;
    return row && toHost(row);
  }

  /** TXT values currently published at _acme-challenge.<hostname>. */
  getTxt(hostname: string): string[] {
    const rows = this.sql(
      `SELECT value FROM acme_txt
       WHERE hostname = ? AND (remove_at IS NULL OR remove_at > ?) ORDER BY rowid`,
    ).all(hostname, this.now()) as Row[];
    return rows.map((row) => row.value as string);
  }

  // --- Changes made on behalf of clients ---------------------------------------------------

  /** Create a registration. Throws if the hostname or pubkey is already in use. */
  createHost(host: { hostname: string; pubkey: string; email: string; ip: string | null }): void {
    this.sql(
      "INSERT INTO hosts (hostname, pubkey, email, ip, last_seen) VALUES (?, ?, ?, ?, ?)",
    ).run(host.hostname, host.pubkey, host.email, host.ip, this.now());
  }

  /** Publish a new IP for the host and record it as seen now. */
  setIp(hostname: string, ip: string): void {
    this.sql("UPDATE hosts SET ip = ?, last_seen = ? WHERE hostname = ?").run(
      ip,
      this.now(),
      hostname,
    );
  }

  /**
   * Record evidence that the host's server is alive. Writes only if the stored time is at
   * least TOUCH_INTERVAL_SECONDS old, so calling this on every ping is cheap.
   */
  touch(hostname: string): void {
    const now = this.now();
    this.sql("UPDATE hosts SET last_seen = ? WHERE hostname = ? AND last_seen <= ?").run(
      now,
      hostname,
      now - TOUCH_INTERVAL_SECONDS,
    );
  }

  addTxt(hostname: string, value: string): void {
    this.sql("DELETE FROM acme_txt WHERE hostname = ? AND remove_at <= ?").run(
      hostname,
      this.now(),
    );
    this.sql("INSERT INTO acme_txt (hostname, value, created) VALUES (?, ?, ?)").run(
      hostname,
      value,
      this.now(),
    );
  }

  /** Delete the host's TXT records immediately. */
  clearTxt(hostname: string): void {
    this.sql("DELETE FROM acme_txt WHERE hostname = ?").run(hostname);
  }

  /**
   * Stop publishing the host's current TXT records `graceSeconds` from now. Records added
   * later are not affected.
   *
   * This is what a client's request to clear its challenges does. Sandstorm asks for all
   * challenges to be cleared as soon as the first of its two (host and *.host) has validated,
   * and only then has the second one checked. That worked against the 2015 server because
   * PowerDNS went on serving deleted records from its cache for a while, so the delay here is
   * required for certificate issuance to work at all.
   */
  retireTxt(hostname: string, graceSeconds: number): void {
    this.sql(
      "UPDATE acme_txt SET remove_at = ? WHERE hostname = ? AND remove_at IS NULL",
    ).run(this.now() + graceSeconds, hostname);
  }

  setRecoveryToken(hostname: string, token: string): void {
    this.sql("UPDATE hosts SET recovery_token = ?, recovery_time = ? WHERE hostname = ?").run(
      token,
      this.now(),
      hostname,
    );
  }

  /** Hand the hostname to a new key and invalidate the recovery token. */
  completeRecovery(hostname: string, newPubkey: string): void {
    this.sql(
      `UPDATE hosts SET pubkey = ?, recovery_token = NULL, recovery_time = NULL, last_seen = ?
       WHERE hostname = ?`,
    ).run(newPubkey, this.now(), hostname);
  }

  // --- Expiry ------------------------------------------------------------------------------

  /**
   * Drop the IP and TXT records of every host not seen for `maxAgeSeconds`. The registration
   * itself is kept. Returns the hostnames that were dropped.
   */
  expireIdleHosts(maxAgeSeconds: number): string[] {
    const cutoff = this.now() - maxAgeSeconds;
    return this.transaction(() => {
      const rows = this.sql(
        "SELECT hostname FROM hosts WHERE ip IS NOT NULL AND last_seen < ?",
      ).all(cutoff) as Row[];
      const hostnames = rows.map((row) => row.hostname as string);
      for (const hostname of hostnames) {
        this.sql("UPDATE hosts SET ip = NULL WHERE hostname = ?").run(hostname);
        this.clearTxt(hostname);
      }
      return hostnames;
    });
  }

  /**
   * Delete TXT records older than `maxAgeSeconds` and those whose removal time has passed.
   * Returns how many were deleted.
   */
  expireTxt(maxAgeSeconds: number): number {
    const now = this.now();
    const result = this.sql("DELETE FROM acme_txt WHERE created < ? OR remove_at <= ?").run(
      now - maxAgeSeconds,
      now,
    );
    return Number(result.changes);
  }

  // --- Administration ----------------------------------------------------------------------

  findHosts(by: { email?: string; ip?: string; pubkey?: string }): Host[] {
    let rows: Row[];
    if (by.email !== undefined) {
      rows = this.sql("SELECT * FROM hosts WHERE email = ? COLLATE NOCASE ORDER BY hostname").all(
        by.email,
      ) as Row[];
    } else if (by.ip !== undefined) {
      rows = this.sql("SELECT * FROM hosts WHERE ip = ? ORDER BY hostname").all(by.ip) as Row[];
    } else if (by.pubkey !== undefined) {
      rows = this.sql("SELECT * FROM hosts WHERE pubkey = ?").all(by.pubkey) as Row[];
    } else {
      rows = [];
    }
    return rows.map(toHost);
  }

  setEmail(hostname: string, email: string): void {
    this.sql("UPDATE hosts SET email = ? WHERE hostname = ?").run(email, hostname);
  }

  /** Remove the host's IP and TXT records without touching its registration. */
  clearIp(hostname: string): void {
    this.transaction(() => {
      this.sql("UPDATE hosts SET ip = NULL WHERE hostname = ?").run(hostname);
      this.clearTxt(hostname);
    });
  }

  setBlocked(hostname: string, blocked: boolean): void {
    this.sql("UPDATE hosts SET blocked = ? WHERE hostname = ?").run(blocked ? 1 : 0, hostname);
  }

  deleteHost(hostname: string): void {
    this.sql("DELETE FROM hosts WHERE hostname = ?").run(hostname);
  }

  logAdmin(command: string, hostname: string | null, detail: string): void {
    this.sql("INSERT INTO admin_log (time, command, hostname, detail) VALUES (?, ?, ?, ?)").run(
      this.now(),
      command,
      hostname,
      detail,
    );
  }

  getAdminLog(limit = 50): AdminLogEntry[] {
    const rows = this.sql("SELECT * FROM admin_log ORDER BY rowid DESC LIMIT ?").all(limit) as Row[];
    return rows.map((row) => ({
      time: row.time as number,
      command: row.command as string,
      hostname: row.hostname as string | null,
      detail: row.detail as string,
    }));
  }

  stats(): Stats {
    const count = (where: string, ...params: number[]): number =>
      (this.sql(`SELECT count(*) AS n FROM hosts WHERE ${where}`).get(...params) as Row).n as number;
    return {
      registered: count("1"),
      live: count("ip IS NOT NULL AND blocked = 0"),
      dropped: count("ip IS NULL"),
      blocked: count("blocked != 0"),
      seenLastDay: count("last_seen >= ?", this.now() - 86400),
      txtRecords: (this.sql("SELECT count(*) AS n FROM acme_txt").get() as Row).n as number,
    };
  }
}
