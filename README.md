# Sandcats

Sandcats is the dynamic DNS service behind `sandcats.io`. A Sandstorm server that opts in gets
a hostname such as `example.sandcats.io`, keeps its address record current by pinging the
service once a minute and calling an HTTPS API when its IP changes, and uses the same API to
publish the `_acme-challenge` TXT records it needs for Let's Encrypt certificates. Clients
authenticate with a self-signed TLS client certificate created by the Sandstorm installer.

The service is run as a courtesy for existing Sandstorm users. There is no promise of
availability.

This repository was rewritten in 2026. The 2015 implementation (Meteor, MongoDB, MySQL,
PowerDNS and nginx) is kept for reference under `legacy/`, and as it was last deployed under
the git tag `meteor-final`.

## Architecture

One Node.js process, written in TypeScript, serves everything:

- `src/dns.ts`: authoritative DNS for the zone, over UDP and TCP.
- `src/ping.ts`: the UDP ping listener that tells clients when their IP has changed.
- `src/api.ts`: the HTTPS API (`/register`, `/update`, `/acme-challenge`,
  `/sendrecoverytoken`, `/recover`) and a plain HTTP listener for certbot's webroot.
- `src/store.ts`: all state, in one SQLite file (`node:sqlite`, WAL mode). Nothing is cached
  in memory, so edits made to the database while the server runs take effect at once.
- `src/expiry.ts`: an hourly sweep that drops the address of hosts idle for 90 days.
- `src/email.ts`: recovery emails through SendGrid.
- `tools/admin.ts`: command-line administration of the live database.
- `tools/import-legacy.ts`: builds the database from a `mongoexport` of the old system.

`plans/rewrite.md` describes the design, the client protocol that must be preserved, the
deliberate changes from the old implementation, and the migration plan.

## Requirements

Node.js 26 or later. Node runs the TypeScript sources directly; there is no build step. The
only runtime dependency is `dns-packet`. `openssl` is needed to make certificates, and the
tests use it too.

```sh
npm install
```

## Running locally

Copy `deploy/config.example.json` and adjust it, or start from this minimal development
config. It uses high ports so that no privileges are needed, listens only on 127.0.0.1, keeps
its files under `data/`, and disables the plain HTTP listener (`httpPort: 0`). With
`sendgridApiKey` empty (the default), emails are logged instead of sent. `config.json` and
`data/` are ignored by git.

```sh
mkdir -p data
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=localhost \
  -days 365 -keyout data/server.key -out data/server.crt
cat > config.json <<'EOF'
{
  "baseDomain": "sandcats.io",
  "nameservers": ["sandcats-ns1.sandstorm.io", "sandcats-ns2.sandstorm.io"],
  "soaMailbox": "hostmaster.sandcats.io",
  "apexIp": "127.0.0.1",
  "bindAddress": "127.0.0.1",
  "dnsPort": 8053,
  "pingPort": 8080,
  "httpsPort": 8443,
  "httpPort": 0,
  "dbPath": "data/sandcats.db",
  "tlsCertPath": "data/server.crt",
  "tlsKeyPath": "data/server.key",
  "emailFrom": "support@example.com"
}
EOF
node src/main.ts config.json
```

`src/config.ts` lists every setting and its default. The config path can also be given in
`SANDCATS_CONFIG`; without either, `/etc/sandcats/config.json` is used. The server logs one
line per event to stdout, starting with `info started ...`. SIGHUP reloads the TLS certificate;
SIGTERM stops it.

To try it, make a client certificate as the Sandstorm installer would, register a hostname,
and look it up:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=client -days 3650 \
  -keyout data/client.key -out data/client.crt
curl -k --cert data/client.crt --key data/client.key -H 'X-Sand: cats' \
  -d rawHostname=alice -d email=alice@example.com https://127.0.0.1:8443/register
dig @127.0.0.1 -p 8053 +short alice.sandcats.io
node tools/admin.ts --config config.json show alice
```

## Tests

```sh
npm test            # all tests, with node:test
npm run typecheck   # tsc --noEmit
```

`test/e2e.test.ts` starts `src/main.ts` as a separate process on temporary files and drives it
through real sockets and the command-line tools. The other test files cover one module each.

## Administration

`deploy/OPERATIONS.md` covers running the service: where things live, logs, the admin tool
(`node tools/admin.ts --help`) with worked examples, the database schema, raw SQL for anything
the tool does not cover, idle expiry, backups, and importing from the legacy system.
`deploy/sandcats.service` is the systemd unit.

## License

Apache License 2.0. See `LICENSE`.
