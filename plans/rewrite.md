# Sandcats rewrite plan

Status: draft, December 2026.

## Goal

Replace the 2015 Meteor/MongoDB/MySQL/PowerDNS/nginx deployment with one small, easily
maintained service, without changing the protocol that deployed Sandstorm servers speak and
without live users noticing.

Sandcats is run as a courtesy. High availability is not a goal; low upkeep is.

## Where things stand

Measured on 2026-12-05 (raw data in `usage-analysis/`, not committed):

- 26,171 registered hostnames; about 125 are in active use. 109 were pinging during a
  10-minute capture, and logs add a further 15 that renewed a certificate or changed IP in the
  previous five weeks.
- Endpoints with real traffic: UDP ping, `/update`, `/acme-challenge`. No successful
  `/register`, `/recover` or `/sendrecoverytoken` in two weeks of logs.
- Production runs Debian 8 with MongoDB 2.4, MySQL, PowerDNS, nginx 1.9 and Node 0.10-era
  Meteor on a GCE `n1-standard-1`, `sandcats1`, in `us-central1-a` (104.197.28.173), plus a
  secondary nameserver VM, `sandcats2` (107.178.211.241), fed by MySQL replication over an SSH
  tunnel. Both are in GCP project `sandstorm-io`. `sandcats2` cannot be reached by SSH but
  still answers DNS and is in sync (same SOA serial as the primary).
- Both addresses are reserved static addresses in `us-central1`. A third, `sandcats-dev`
  (104.154.74.162), is reserved and unused.
- `sandcats-ns1.sandstorm.io` and `sandcats-ns2.sandstorm.io` are A records with TTL 300 in the
  `sandstorm.io` zone on Cloudflare.
- The SendGrid API key on the server is valid and has the `mail.send` scope.
- The code running in production matches `master` (tag `meteor-final`), now under `legacy/`.

### A bug in production worth knowing about

Sandstorm's installer creates each server's client certificate with a 10-year lifetime.
nginx's `ssl_verify_client optional_no_ca` tolerates self-signed certificates but not expired
ones: it answers `400 The SSL certificate error` itself, before the app sees the request.
Verified by sending production one request with a fresh self-signed cert (reaches the app) and
one with an expired cert (nginx's 231-byte 400 page).

Five servers are receiving exactly that 231-byte response on every `/acme-challenge` attempt
(`switchborg`, `suya`, `kwijibo`, `asban`, `avengergear`), which fits installs from 2016 or
earlier. Their certificates can no longer renew. Every remaining server will hit the same wall
ten years after it was installed. The rewrite fixes this by ignoring certificate validity dates
(see "Deliberate changes").

## Scope

Carried over:

- UDP ping on port 8080.
- HTTPS API: `/register`, `/update`, `/acme-challenge`, `/sendrecoverytoken`, `/recover`.
- `/getcertificate`, as the 410 stub it already is.
- Authoritative DNS for `sandcats.io`.
- `/` (redirect to the docs), `/terms`, `/privacy`.

Dropped:

- `/reserve` and `/registerreserved` (unused since January 2016).
- GlobalSign integration, usage reporting, the `certificateRequests` collection (171,457 rows).
- The `sandcatz.io` development zone.
- The secondary nameserver VM and MySQL replication.
- The Meteor web client, `/generate500`, `/sockjs`.

## Protocol to preserve

Sources of truth: `legacy/sandcats/server/register.js`, `legacy/sandcats/lib/validation.js`,
`legacy/sandcats/server/udppings.js`, and on the client side Sandstorm's
`shell/imports/server/sandcats.js`, `acme-dns-01-sandcats/index.js` and `install.sh`.

### UDP ping (port 8080, IPv4)

- Client sends `<hostname> <16-char secret>` once a minute.
- If the secret is not exactly 16 characters, ignore the packet.
- If a registration exists with that hostname and an IP equal to the packet's source address,
  send nothing. Otherwise, including for unknown hostnames, reply with the 16-byte secret.
- A reply makes the client POST `/update`.

### HTTPS API

Common to every endpoint:

- Body is `application/x-www-form-urlencoded`.
- Non-POST gets `403 {"text":"Must POST."}`. A missing `X-Sand: cats` header gets
  `403 {"text":"Your client is misconfigured. You need X-Sand: cats"}`.
- The client's identity (`pubkey`) is the SHA-1 fingerprint of its TLS client certificate, as
  40 lowercase hex characters. The certificate is self-signed and never validated.
- The client's IP is the TCP source address, never a header or form field.
- `rawHostname` must match `^[0-9a-zA-Z-]+$`, be 1 to 20 characters, and is lowercased.
- Responses are JSON with `Content-Type: text/json`, unless the request has exactly
  `Accept: text/plain`, in which case the body is the `text` field alone. `install.sh` prints
  that text to the user, so the wording of each message is kept verbatim.
- Clients act only on the status code, plus `text` in the installer. The exact shape of the
  `error` object from the old validation library does not need to be reproduced.

| Endpoint | Fields | Behaviour |
|---|---|---|
| `/register` | `rawHostname`, `email`, client cert | 400 if the hostname is taken, on the blocked list, starts or ends with a hyphen, or contains `--`; if the email is invalid; if there is no client cert; or if the key already owns a hostname. Otherwise create the registration with the caller's IP and return 200 `Successfully registered!` |
| `/update` | `rawHostname`, client cert | 400 on malformed input. 403 `Not authorized.` unless hostname and key match a registration. Otherwise set the IP to the caller's address and return 200 `Update successful.` |
| `/acme-challenge` | `rawHostname`, optional `value`, client cert | Same authorization as `/update`. `value` is printable ASCII, at most 255 characters. With a value: add a TXT record at `_acme-challenge.<host>`, keeping existing ones (a wildcard certificate needs two at once). Without: delete all of that host's TXT records. Always JSON. |
| `/sendrecoverytoken` | `rawHostname` | 400 `There is no such domain. You can register it!` if unknown. At most two sends per hostname per 15 minutes; beyond that return 200 `Too many attempts recently. Wait 15 minutes.` Otherwise store a fresh 40-character token, email it to the address on file, and return 200. |
| `/recover` | `rawHostname`, `recoveryToken`, client cert | 400 if the key already owns a hostname. 400 `Bad recovery token.` unless the token matches and is under 15 minutes old. Otherwise replace the registration's key, clear the token, send the confirmation email, return 200. The installer then calls `/update`. |
| `/getcertificate` | any | 410 with the existing message. |

The blocked-hostname list and all message strings are copied from `validation.js` and
`register.js`.

### DNS

Current behaviour, recorded from production with `dig`:

- All records have TTL 60. SOA is
  `sandcats-ns1.sandstorm.io. hostmaster.sandcats.io. <serial> 60 60 604800 3600`.
- Apex: `A 104.197.28.173`, `NS sandcats-ns1.sandstorm.io.` and `sandcats-ns2.sandstorm.io.`,
  `MX 10 mx.sendgrid.net.`
- Three SendGrid CNAMEs: `em7236`, `s1._domainkey`, `s2._domainkey`.
- Per host: `A` at `<host>.sandcats.io` and at every name beneath it (wildcard, any depth).
- `TXT` at `_acme-challenge.<host>.sandcats.io` when a challenge is set.
- An existing name queried for a type it lacks (AAAA, CAA, TXT) returns NOERROR with an empty
  answer and the SOA in the authority section.
- Unknown hosts return NXDOMAIN with the SOA.
- Answers echo the query name's letter case and match case-insensitively.
- No DNSSEC. No IPv6 records.

## Deliberate changes

1. **Expired client certificates are accepted.** The fingerprint is the identity; validity
   dates are ignored. This repairs the servers described above. They retry renewal every six
   hours, so they should recover on their own after cutover.
2. **Idle hosts are dropped after 90 days** (next section).
3. **Out-of-zone queries get REFUSED** instead of an empty NOERROR.
4. **Request failures are logged** with the hostname and reason. The old server logs nothing
   for most 400s, which is why the certificate problem went unnoticed.

Known oddity kept as is: `bithaven` runs Sandstorm at `sandstorm.bithaven.sandcats.io`, so its
client pings as `sandstorm.bithaven`, never matches, and gets a 400 from `/update` every
minute. Its wildcard record and certificate renewals work, so it is left alone.

## Idle-host expiry

- Each registration has a `last_seen` time. It is refreshed by a UDP ping whose source address
  matches the IP on file, and by any successful `/register`, `/update`, `/acme-challenge` or
  `/recover`.
- A ping from a non-matching address does not count. It triggers `/update`, which is
  authenticated and does count. This stops unauthenticated packets keeping a dead host alive.
- A sweep runs hourly. A host with `last_seen` older than 90 days has its IP cleared and its
  TXT records deleted. DNS then answers NXDOMAIN for it.
- The registration (hostname, key, email) is kept indefinitely. When the server comes back, its
  first ping finds no matching IP, gets a reply, and its `/update` restores the records within
  a minute. The email address has to be kept because it is the only way to recover a hostname
  whose key has been lost.
- TXT records older than 24 hours are deleted regardless; a challenge lives for seconds.
- To avoid a disk write per ping, `last_seen` is only rewritten when the stored value is more
  than an hour old. That is about one small write per live host per hour.
- At import, every host gets `last_seen` = cutover time, since no history exists. About 26,000
  hosts will therefore drop together 90 days after cutover.

## Architecture

One Node.js process, written in TypeScript, on one small VM.

```
              UDP 8080           UDP+TCP 53          TCP 443 / 80
                 |                    |                    |
             ping.ts               dns.ts               api.ts
                 \                    |                    /
                  +------------- store.ts -----------------+
                                      |
                              SQLite file (WAL)  <---  sqlite3 / admin CLI
                                      |
                     expiry.ts (hourly)   email.ts (SendGrid)
```

- **Runtime:** Node 26 LTS, running TypeScript directly via type stripping. `tsc` is used only
  for type checking in development.
- **Dependencies:** `dns-packet` for DNS wire encoding, and nothing else at runtime. SQLite
  comes from the built-in `node:sqlite`, which is at release-candidate stability in Node 26.
- **State:** the SQLite file is the only state. The server keeps no copy in memory: every
  ping, DNS query and API call is a primary-key lookup through a prepared statement, which
  costs microseconds and is far below anything the traffic (about two pings and a handful of
  DNS queries per second) could stress. The consequence that matters is that an edit made to
  the database from outside takes effect on the next query, with no restart or reload.
- **TLS:** Node's `https` server with `requestCert: true, rejectUnauthorized: false`. The
  fingerprint comes from the peer certificate, normalised to lowercase hex without colons.
- **Server certificate:** certbot with the webroot method, as today. The service serves
  `/.well-known/acme-challenge/` on port 80 from a directory and reloads its certificate on
  SIGHUP from a certbot deploy hook.
- **Email:** SendGrid's HTTP API via `fetch`, using the existing API key, sending from
  `support@sandstorm.io` with the existing two templates and auto-reply-suppression headers.
- **Privileges:** runs as an unprivileged user under systemd with `CAP_NET_BIND_SERVICE` and
  the usual sandboxing options.
- **Config:** one small file: base domain, nameserver names, apex IP, extra static records
  (the SendGrid MX and CNAMEs), SendGrid key, certificate paths, data directory.

### Storage

```sql
CREATE TABLE hosts (
  hostname       TEXT PRIMARY KEY,
  pubkey         TEXT NOT NULL UNIQUE,
  email          TEXT NOT NULL,
  ip             TEXT,               -- NULL when dropped for inactivity
  last_seen      INTEGER NOT NULL,   -- unix seconds
  recovery_token TEXT,
  recovery_time  INTEGER
);

CREATE TABLE acme_txt (
  hostname TEXT NOT NULL REFERENCES hosts(hostname),
  value    TEXT NOT NULL,
  created  INTEGER NOT NULL
);
```

The uniqueness of `pubkey` is assumed by the old code but not enforced by MongoDB; the import
tool must check it.

The database runs in WAL mode so that other processes can read and write it while the server
is running.

### Administration

Occasional manual fixes (correcting an email address, removing an IP someone no longer wants
published, freeing a hostname) must be easy for a person or an agent with SSH access.

Because the database is the live state, the `sqlite3` command-line tool is a complete admin
interface. On top of it, `tools/admin.ts` wraps the common operations so they are validated
and leave a record:

| Command | Effect |
|---|---|
| `admin show <hostname>` | Print the registration, its TXT records, and how long since it was last seen. |
| `admin find --email <addr>` / `--ip <addr>` / `--pubkey <hex>` | List matching registrations. |
| `admin set-email <hostname> <addr>` | Change the email address on file. |
| `admin clear-ip <hostname>` | Remove the IP and TXT records. DNS answers NXDOMAIN at once. |
| `admin block <hostname>` / `unblock` | As `clear-ip`, and also refuse `/update` so a still-running server cannot republish its address. |
| `admin delete <hostname>` | Remove the registration entirely, freeing the name. |
| `admin stats` | Counts of registered, live and dropped hosts, and hosts seen in the last day. |

- `block` needs one more column, `blocked INTEGER NOT NULL DEFAULT 0`, checked by `/update`,
  `/acme-challenge` and the DNS responder. Without it, `clear-ip` on a server that is still
  pinging would be undone within a minute.
- Every command that changes data appends a row to an `admin_log` table (time, command,
  hostname, old and new values).
- `deploy/OPERATIONS.md` documents the commands, the schema, and equivalent raw SQL for
  anything the tool does not cover.

### DNS responder

Written by hand on top of `dns-packet`; the record set is tiny. Requirements, each with a test:

- UDP and TCP on port 53.
- EDNS: honour the advertised payload size, include an OPT record in replies, set the
  truncation bit when an answer does not fit.
- Authoritative-answer flag set; recursion never offered.
- NODATA versus NXDOMAIN exactly as listed under "Protocol to preserve". Let's Encrypt queries
  CAA for every name it validates and fails issuance on SERVFAIL or timeout.
- Echo the question name with its original case.
- Unknown query types and classes answered with NODATA or NOTIMP as appropriate, never
  dropped. Malformed packets dropped without crashing.
- `ANY` answered minimally.
- The SOA serial is the current time in seconds. With no secondaries nothing depends on it,
  and deriving it from the clock means out-of-band database edits need no bookkeeping.

### Layout

```
src/        main.ts  config.ts  store.ts  dns.ts  ping.ts  api.ts  validation.ts
            email.ts  expiry.ts
static/     terms.html  privacy.html  email templates   (copied from legacy/)
test/       unit and end-to-end tests
tools/      import-legacy.ts  admin.ts
deploy/     systemd unit, VM setup notes, OPERATIONS.md
legacy/     the 2015 implementation, kept for reference
plans/      this file
```

## Data migration

`tools/import-legacy.ts` reads a `mongoexport` of `userRegistrations` and writes the SQLite
file.

- Imports hostname, key, email and IP for all 26,171 rows. Pending recovery tokens are not
  carried over (they last 15 minutes).
- Imports no TXT records; all 380 in the PowerDNS table are stale.
- Reports and stops on duplicate hostnames, duplicate keys, or values that fail validation, so
  each case can be decided by hand.
- Cross-checks the imported IPs against the PowerDNS `records` table, which should agree.

## Testing

- **Unit:** validation rules, DNS responder cases, expiry logic with a fake clock.
- **End-to-end:** start the server on high ports with a temporary database and drive it with
  real sockets: UDP pings, HTTPS with generated client certificates (including an expired
  one), DNS over UDP and TCP, and admin commands run against the live database. The scenarios
  in `legacy/sandcats/integration_tests.py` are ported as the baseline.
- **Client compatibility:** run Sandstorm's own `acme-dns-01-sandcats` module and the `curl`
  invocations from `install.sh` against a local instance.
- **DNS comparison:** with a fresh import loaded on the new VM, replay the query names from
  `usage-analysis/dns_queries.tsv` against old and new and diff response code, flags and
  records. Differences should be limited to the deliberate changes and IPs that moved
  in between.

### What is left until after cutover

There is no development zone and no staging deployment. The bar for cutover is that DNS
lookups of existing registrations keep working, which the DNS comparison establishes
beforehand. If updates, registration, recovery or certificate renewal turn out to be broken
afterwards, clients retry (pings every minute, renewals every six hours) while it is fixed,
and nobody is owed better availability than that.

The real-client checks therefore happen against production, right after cutover, using a
throwaway VM and the stock Sandstorm installer (no Sandstorm server under our control exists
today):

- Install and register a new hostname: `/register`, pings, and a first Let's Encrypt
  certificate through `/acme-challenge` and the DNS responder.
- Give the VM a new external address: ping reply and `/update`.
- Reinstall and recover the hostname: `/sendrecoverytoken`, a real SendGrid email, `/recover`.
  `kenton.sandcats.io` is also available for recovering a pre-existing registration.

## Deployment and cutover

Cutover is done by moving the existing static address to the new VM, not by changing DNS.
Both VMs are in `us-central1` and the address is already reserved, so the move takes seconds,
nothing is cached anywhere, and rollback is moving it back. The only DNS change is retiring
`sandcats-ns2`.

1. Create a new `e2-micro` VM in `us-central1`, project `sandstorm-io`, on current Debian
   stable, with network tags `dns`, `dev` and `http` (the existing firewall rules for ports 53,
   8080, 80 and 443), unattended security upgrades, and a daily disk snapshot schedule. It
   starts with an ephemeral address. Install Node 26, certbot and the service.
2. Retire the secondary, at least a day before cutover:
   1. In Cloudflare, point `sandcats-ns2.sandstorm.io` at 104.197.28.173.
   2. After a day, stop `sandcats2`.

   This has to come first. `sandcats2` serves a replica of the old database, and would hand
   out stale answers to half of all queries after cutover.
3. Copy the existing `sandcats.io` certificate and key to the new VM so HTTPS works the moment
   the address moves.
4. Rehearse: import a snapshot on the new VM and run the DNS comparison against its ephemeral
   address. This is the go/no-go check.
5. Cutover, expected to take a few minutes:
   1. Stop the old `sandcats` service so no writes are lost.
   2. Export `userRegistrations`, import on the new VM, start the service.
   3. Move address `sandcats1` (104.197.28.173) from the old VM to the new one.
6. Verify at once: DNS answers from outside for a sample of live hosts, pings arriving and
   matching, an `/update` succeeding in the log.
7. Run the real-client checks listed under Testing, and fix whatever they turn up.
8. Watch the log for a day, in particular for the five expired-certificate servers renewing.

**Rollback:** move the address back and start the old service. This is for the case where DNS
itself is wrong; other faults are fixed in place. IP changes made in the meantime repair
themselves through pings; a registration or recovery made in the window would be lost, and
none occurred in the two weeks sampled.

**Afterwards:** keep `sandcats1` stopped for a month, then delete both old VMs and release the
`sandcats2` address and the unused `sandcats-dev` address. Run certbot once on the new VM to
confirm renewal works there.

## Milestones

1. Skeleton: config, store, schema, import tool run against a real export.
2. DNS responder and its tests.
3. UDP ping and `/update`, `/acme-challenge`.
4. `/register`, recovery flow, email.
5. Expiry sweep and admin tool.
6. End-to-end suite and client-compatibility tests.
7. New VM; retire the secondary; rehearsal and DNS comparison.
8. Cutover, then real-client checks.

## Decisions made

- Registrations and their email addresses are kept indefinitely, including for dropped hosts.
- TypeScript on Node 26 with `node:sqlite`.
- `/reserve` and `/registerreserved` are dropped.
- One server; no secondary nameserver.
- The old implementation stays under `legacy/` permanently.
- Cutover moves the static address rather than changing DNS.
- No development zone or staging deployment. Only DNS correctness is verified before cutover;
  everything else is verified, and if necessary fixed, in production afterwards.
