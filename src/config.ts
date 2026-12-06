// Service configuration, loaded from a JSON file.

import { readFileSync } from "node:fs";

/** A fixed record in the zone that is not tied to a registered host. */
export interface StaticRecord {
  /** Fully qualified, lowercase, no trailing dot. Must be at or below the base domain. */
  name: string;
  type: "A" | "MX" | "CNAME" | "TXT";
  /** A: dotted quad. CNAME: target name. TXT: text. MX: exchange name. */
  value: string;
  /** MX only. */
  priority?: number;
}

export interface Config {
  /** The zone we are authoritative for, e.g. "sandcats.io". Lowercase, no trailing dot. */
  baseDomain: string;
  /** NS record targets for the zone. The first is also the SOA primary. */
  nameservers: string[];
  /** SOA RNAME in DNS form, e.g. "hostmaster.sandcats.io". */
  soaMailbox: string;
  /** A record for the zone apex (the address of this server). */
  apexIp: string;
  /** Extra fixed records (mail routing and the like). */
  staticRecords: StaticRecord[];
  /** TTL for every record we serve. */
  ttl: number;

  /** Address to bind all listeners to. */
  bindAddress: string;
  dnsPort: number;
  pingPort: number;
  httpsPort: number;
  /** Plain HTTP listener (ACME webroot and redirects). 0 disables it. */
  httpPort: number;

  /** Path of the SQLite database file. */
  dbPath: string;
  /** PEM files for the HTTPS listener. Re-read on SIGHUP. */
  tlsCertPath: string;
  tlsKeyPath: string;
  /**
   * certbot webroot (its -w option). Files under <acmeWebroot>/.well-known/acme-challenge/ are
   * served on the HTTP listener. Empty disables it.
   */
  acmeWebroot: string;
  /** Directory holding terms.html, privacy.html and the email templates. */
  staticDir: string;

  /** SendGrid API key. Empty means emails are logged instead of sent. */
  sendgridApiKey: string;
  emailFrom: string;

  /** Where GET / redirects to. */
  docsUrl: string;
  /** Hosts with no activity for this many days have their IP dropped. */
  idleDays: number;
  /**
   * How long challenge TXT records stay published after the client asks to clear them. Must
   * not be 0: Sandstorm clears its challenges before the second one has been checked, and
   * relied on the old PowerDNS caches (roughly 20 to 90 seconds) to keep them visible.
   */
  txtClearGraceSeconds: number;
}

const DEFAULTS: Partial<Config> = {
  staticRecords: [],
  ttl: 60,
  bindAddress: "0.0.0.0",
  dnsPort: 53,
  pingPort: 8080,
  httpsPort: 443,
  httpPort: 80,
  acmeWebroot: "",
  staticDir: new URL("../static", import.meta.url).pathname,
  sendgridApiKey: "",
  docsUrl: "https://docs.sandstorm.io/en/latest/administering/sandcats/",
  idleDays: 90,
  txtClearGraceSeconds: 120,
};

const REQUIRED: (keyof Config)[] = [
  "baseDomain",
  "nameservers",
  "soaMailbox",
  "apexIp",
  "dbPath",
  "tlsCertPath",
  "tlsKeyPath",
  "emailFrom",
];

/** Fill in defaults and check that required settings are present. */
export function makeConfig(partial: Partial<Config>): Config {
  const config = { ...DEFAULTS, ...partial } as Config;
  for (const key of REQUIRED) {
    if (config[key] === undefined || config[key] === "") {
      throw new Error(`config: missing required setting "${key}"`);
    }
  }
  if (!Array.isArray(config.nameservers) || config.nameservers.length === 0) {
    throw new Error("config: nameservers must be a non-empty array");
  }
  config.baseDomain = config.baseDomain.toLowerCase().replace(/\.$/, "");
  for (const record of config.staticRecords) {
    record.name = record.name.toLowerCase().replace(/\.$/, "");
    const inZone =
      record.name === config.baseDomain || record.name.endsWith("." + config.baseDomain);
    if (!inZone) {
      throw new Error(`config: static record "${record.name}" is outside ${config.baseDomain}`);
    }
    // A CNAME replaces every other record at its name, which at the apex means SOA and NS.
    if (record.type === "CNAME" && record.name === config.baseDomain) {
      throw new Error("config: a CNAME record is not allowed at the zone apex");
    }
  }
  return config;
}

export function loadConfig(path: string): Config {
  return makeConfig(JSON.parse(readFileSync(path, "utf8")) as Partial<Config>);
}
