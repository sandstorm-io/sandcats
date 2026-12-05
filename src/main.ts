// Entry point: wires the listeners together and handles signals.
//
// Usage: node src/main.ts [path/to/config.json]
// The config path may also be given in SANDCATS_CONFIG; the default is /etc/sandcats/config.json.

import { startApiServers } from "./api.ts";
import { loadConfig } from "./config.ts";
import { startDnsServer } from "./dns.ts";
import { makeMailer } from "./email.ts";
import { startExpiryTimer } from "./expiry.ts";
import { consoleLogger as log } from "./log.ts";
import { startPingServer } from "./ping.ts";
import { Store } from "./store.ts";

const configPath = process.argv[2] ?? process.env.SANDCATS_CONFIG ?? "/etc/sandcats/config.json";
const config = loadConfig(configPath);
const store = new Store(config.dbPath);

// Startup must succeed completely or fail loudly: a process that is up but missing a listener
// would look healthy to systemd. So the catch-all handlers below are installed only afterwards.
async function start() {
  const dns = await startDnsServer(store, config, log);
  const ping = await startPingServer(store, config, log);
  const api = await startApiServers({ store, config, log, mailer: makeMailer(config, log) });
  const expiry = startExpiryTimer(store, config, log);
  return { dns, ping, api, expiry };
}
const { dns, ping, api, expiry } = await start().catch((err: unknown) => {
  log.error("startup-failed", { err });
  process.exit(1);
});

// Once running, a bug in one request must not take DNS down for everyone. Log and carry on.
process.on("uncaughtException", (err) => log.error("uncaught-exception", { err }));
process.on("unhandledRejection", (err) => log.error("unhandled-rejection", { err }));

log.info("started", {
  baseDomain: config.baseDomain,
  db: config.dbPath,
  dnsPort: dns.udpPort,
  dnsTcpPort: dns.tcpPort,
  pingPort: ping.port,
  httpsPort: api.httpsPort,
  httpPort: api.httpPort,
  hosts: store.stats().registered,
});

// certbot's deploy hook sends SIGHUP after renewing the server's own certificate.
process.on("SIGHUP", () => {
  log.info("reload-certificate");
  api.reloadCertificate();
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("stopping", { signal });
  expiry.stop();
  // Give in-flight requests a moment, but never hang: systemd is waiting.
  const timeout = setTimeout(() => process.exit(0), 5000);
  timeout.unref();
  await Promise.allSettled([dns.close(), ping.close(), api.close()]);
  store.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
