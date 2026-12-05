# Sandcats operations

## What the service is

Sandcats gives each Sandstorm server that asks for one a hostname under `sandcats.io`, and
keeps that name's DNS record pointing at the server's current IP address. Servers register
over an HTTPS API, authenticate with a self-signed client certificate whose SHA-1 fingerprint
is their identity, send a UDP ping every minute so the service notices address changes, and
set `_acme-challenge` TXT records to get Let's Encrypt certificates. One Node.js process serves
the API, the pings and authoritative DNS for the zone, with all state in one SQLite file.

`plans/rewrite.md` explains the design and the reasons for it.

## Where things live

These are the intended paths. The deploy notes in this directory are authoritative if they
differ.

| What | Where |
|---|---|
| Config file | `/etc/sandcats/config.json` |
| Database | `/var/lib/sandcats/sandcats.db` (the `dbPath` setting), plus `sandcats.db-wal` and `sandcats.db-shm` next to it while it is in use |
| Service | systemd unit `sandcats` |
| Code | a checkout of this repository; commands below are run from its top directory |

The database is the only state. The server keeps nothing in memory between requests, so a
change made to the database by the admin tool or by `sqlite3` takes effect on the next DNS
query, ping or API call, with no restart.

Run the admin tool and `sqlite3` as the user that owns the database file (the service's
user), for example with `sudo -u <service user>`. SQLite creates the `-wal` and `-shm` files
when it opens a database; if root creates them, the service may then be unable to open them.

## Logs

```sh
journalctl -u sandcats                 # everything
journalctl -u sandcats -f              # follow
journalctl -u sandcats --since today | grep alice
```

One line per event, `info` or `error`, then an event name and `key=value` fields. Email
addresses are never logged. The expiry sweep logs `expiry.sweep` once an hour with counts,
`expiry.dropped host=<name>` for each host it drops, and `expiry.failed` if a sweep failed
(the next one still runs).

## The admin tool

```sh
node tools/admin.ts --help
```

It finds the database from `--db PATH`, else `$SANDCATS_DB`, else `dbPath` in the config file
(`--config PATH`, else `$SANDCATS_CONFIG`, else `/etc/sandcats/config.json`). It refuses to
open a database path that does not exist rather than create an empty one.

Every command that changes data checks the host exists, writes a row to the `admin_log`
table recording old and new values, and prints one line of confirmation. Add
`--note "<text>"` to record why (a request reference, say). `show`, `find`, `stats` and
`log` accept `--json`. Exit status is 0 on success, 1 on an error such as an unknown host,
2 on bad usage.

The examples use `alice` as the hostname.

### Look up who owns a hostname

```sh
node tools/admin.ts show alice
```

Prints the key fingerprint, email address, IP, whether it is blocked, when it was last seen,
whether a recovery token is pending (never the token), its TXT records, and recent admin log
entries for it. The email address is the only contact information there is. It is private:
do not pass it on without a reason the owner would accept.

To go the other way:

```sh
node tools/admin.ts find --email alice@example.com
node tools/admin.ts find --ip 203.0.113.5
node tools/admin.ts find --pubkey 1e71c11ee74266e140514b057dac99816e50e324
```

One line per match: hostname, IP, last seen, `blocked=yes|no`, tab-separated. Email matching
ignores case. `--pubkey` accepts upper case and colon-separated fingerprints as `openssl`
prints them.

### Fix someone's email address

Owners cannot change their address themselves; it is set at registration. The address
matters because hostname recovery (for a server whose key was lost) sends a token to it.
Before changing it, satisfy yourself the request comes from the owner, for example by a
message from the old address.

```sh
node tools/admin.ts set-email alice new-address@example.com --note "requested from old address 2027-03-01"
```

### Remove an IP someone no longer wants published

Two choices:

- `clear-ip` removes the IP and TXT records. DNS answers NXDOMAIN at once. But if the
  owner's server is still running, its next ping (within a minute) finds no matching IP, it
  calls `/update`, and the address is back. Use it only when the server is already gone.
- `block` does the same and also refuses `/update` and `/acme-challenge` for the host, and
  DNS serves nothing for it, so a running server cannot republish. Use it when the server
  may still be running.

```sh
node tools/admin.ts block alice --note "owner asked to stop publishing the address"
```

`unblock` lets updates through again. It does not restore the IP; the server's next ping
does that.

### Free up a hostname

```sh
node tools/admin.ts delete alice                 # shows what would be deleted, changes nothing
node tools/admin.ts delete alice --yes --note "owner released it"
```

The registration and its TXT records are removed, and the name and key can be registered
again immediately. Anything still running with the old key will get `403` from `/update`.
The `admin_log` row keeps the deleted values (key, email, IP) in case the deletion has to be
undone by hand.

### "My hostname stopped working"

1. `node tools/admin.ts show alice`.
2. Unknown host: it was never registered, or was deleted (`node tools/admin.ts log --limit 200`
   shows deletions, or see the SQL below).
3. `blocked: yes`: an administrator blocked it; the admin log entry should say why.
4. `ip: (none)` and last seen more than 90 days ago: it was dropped by the idle sweep (see
   "Idle expiry"). Running the Sandstorm server again brings it back within a minute or two;
   nothing needs doing here.
5. `ip: (none)` and recently seen: someone cleared it (check the admin log), or the server has
   not called `/update` since. If the owner's server is running, look in the journal for its
   hostname: `403 Not authorized` on `/update` means the server's key does not match the one on
   file, which happens after a reinstall. The fix is the recovery flow (the Sandstorm installer
   offers it), which emails a token to the address on file. If that address is dead, verify
   ownership some other way and use `set-email`, then have them recover.
6. IP present but wrong: the server should correct it within a minute of its next ping. Check
   for pings and `/update` lines for the hostname in the journal.
7. Check what DNS actually answers: `dig +short alice.sandcats.io @sandcats-ns1.sandstorm.io`.

### Other commands

```sh
node tools/admin.ts stats               # registered, live, dropped, blocked, seen in last day, TXT records
node tools/admin.ts log --limit 50      # recent admin_log entries, newest first
node tools/admin.ts clear-ip alice
node tools/admin.ts unblock alice
```

## Database schema

The database is SQLite in WAL mode. Times are Unix seconds (UTC).

`hosts`: one row per registration.

| Column | Meaning |
|---|---|
| `hostname` | Primary key. 1-20 characters of `[0-9a-z-]`, lowercase. The DNS name is `<hostname>.sandcats.io`, and every name beneath it. |
| `pubkey` | SHA-1 fingerprint of the owner's client certificate, 40 lowercase hex characters. Unique. This is the owner's identity for `/update`, `/acme-challenge` and `/recover`. |
| `email` | Address given at registration. Used only for recovery emails. Kept indefinitely, including for dropped hosts. |
| `ip` | IPv4 address served in DNS. `NULL` when never set, dropped for inactivity, or cleared by an administrator; DNS then answers NXDOMAIN. |
| `last_seen` | Last evidence the owner's server is running: a ping from the IP on file, or a successful `/register`, `/update`, `/acme-challenge` or `/recover`. Rewritten at most once an hour per host. |
| `blocked` | 1 if an administrator blocked the host: no DNS records served, `/update` and `/acme-challenge` refused. Default 0. |
| `recovery_token` | Pending recovery token, or `NULL`. Secret: do not print or share it. |
| `recovery_time` | When `recovery_token` was issued. Tokens are valid for 15 minutes. |

`acme_txt`: TXT records at `_acme-challenge.<hostname>.sandcats.io`, set during Let's Encrypt
DNS validation. A host can have several at once (a wildcard certificate needs two).

| Column | Meaning |
|---|---|
| `hostname` | The host, referencing `hosts`. Deleted with the host when foreign keys are on (the server and admin tool turn them on; the `sqlite3` shell does not by default). |
| `value` | The TXT string. |
| `created` | When it was added. Deleted by the hourly sweep after 24 hours. |

`admin_log`: one row per change made with the admin tool.

| Column | Meaning |
|---|---|
| `time` | When. |
| `command` | Admin command, e.g. `set-email`. |
| `hostname` | The host affected. |
| `detail` | Old and new values, and the `--note` text if given. |

## Raw SQL

The `sqlite3` shell, if installed, is a complete admin interface, and is the way to do anything
the admin tool does not cover. Prefer the admin tool for the operations it has: it validates
input and writes `admin_log`, which the SQL below does only if you include the `INSERT`.

Open the live database like this. The timeout makes the shell wait for the server's writes
instead of failing with "database is locked"; foreign keys make deletes cascade.

```sh
sqlite3 /var/lib/sandcats/sandcats.db
```
```sql
.timeout 5000
PRAGMA foreign_keys = ON;
.mode box
```

Equivalents of the admin commands (`unixepoch()` needs SQLite 3.38 or later):

```sql
-- show
SELECT hostname, pubkey, email, ip, blocked, datetime(last_seen, 'unixepoch') AS last_seen,
       recovery_token IS NOT NULL AS recovery_pending
  FROM hosts WHERE hostname = 'alice';
SELECT value, datetime(created, 'unixepoch') FROM acme_txt WHERE hostname = 'alice';
SELECT datetime(time, 'unixepoch'), command, detail FROM admin_log
  WHERE hostname = 'alice' ORDER BY rowid DESC LIMIT 20;

-- find
SELECT hostname, ip, datetime(last_seen, 'unixepoch'), blocked FROM hosts
  WHERE email = 'alice@example.com' COLLATE NOCASE;     -- or: WHERE ip = '...' / WHERE pubkey = '...'

-- set-email
BEGIN;
INSERT INTO admin_log VALUES (unixepoch(), 'set-email', 'alice',
  'email: ' || (SELECT email FROM hosts WHERE hostname = 'alice') || ' -> new@example.com; via sqlite3');
UPDATE hosts SET email = 'new@example.com' WHERE hostname = 'alice';
COMMIT;

-- clear-ip
BEGIN;
UPDATE hosts SET ip = NULL WHERE hostname = 'alice';
DELETE FROM acme_txt WHERE hostname = 'alice';
INSERT INTO admin_log VALUES (unixepoch(), 'clear-ip', 'alice', 'via sqlite3');
COMMIT;

-- block / unblock
BEGIN;
UPDATE hosts SET blocked = 1, ip = NULL WHERE hostname = 'alice';
DELETE FROM acme_txt WHERE hostname = 'alice';
INSERT INTO admin_log VALUES (unixepoch(), 'block', 'alice', 'via sqlite3');
COMMIT;
UPDATE hosts SET blocked = 0 WHERE hostname = 'alice';

-- delete (TXT rows first, in case foreign keys are off)
BEGIN;
INSERT INTO admin_log SELECT unixepoch(), 'delete', hostname,
  'deleted: pubkey=' || pubkey || ' email=' || email || ' ip=' || coalesce(ip, '(none)') || '; via sqlite3'
  FROM hosts WHERE hostname = 'alice';
DELETE FROM acme_txt WHERE hostname = 'alice';
DELETE FROM hosts WHERE hostname = 'alice';
COMMIT;

-- stats
SELECT count(*) AS registered,
       sum(ip IS NOT NULL AND blocked = 0) AS live,
       sum(ip IS NULL) AS dropped,
       sum(blocked != 0) AS blocked,
       sum(last_seen >= unixepoch() - 86400) AS seen_last_day
  FROM hosts;

-- log
SELECT datetime(time, 'unixepoch'), command, hostname, detail FROM admin_log
  ORDER BY rowid DESC LIMIT 20;
```

Other useful queries:

```sql
-- Hosts seen in the last day.
SELECT hostname, ip, datetime(last_seen, 'unixepoch') FROM hosts
  WHERE last_seen >= unixepoch() - 86400 ORDER BY last_seen DESC;

-- Hosts the sweep will drop in the next 7 days (90-day limit: last seen more than 83 days ago).
SELECT hostname, ip, datetime(last_seen, 'unixepoch') FROM hosts
  WHERE ip IS NOT NULL AND last_seen < unixepoch() - 83 * 86400 ORDER BY last_seen;

-- Live hosts by number of days since last seen.
SELECT (unixepoch() - last_seen) / 86400 AS days, count(*) FROM hosts
  WHERE ip IS NOT NULL GROUP BY days ORDER BY days;

-- IPs shared by several hostnames.
SELECT ip, group_concat(hostname, ' ') FROM hosts WHERE ip IS NOT NULL
  GROUP BY ip HAVING count(*) > 1;

-- Pending TXT records.
SELECT hostname, value, datetime(created, 'unixepoch') FROM acme_txt ORDER BY created;
```

## Idle expiry

A sweep runs about 30 seconds after the service starts and then every hour (`src/expiry.ts`).
It:

- clears the IP and TXT records of every host whose `last_seen` is more than `idleDays` days
  ago (setting in the config file, default 90), so DNS answers NXDOMAIN for it;
- deletes TXT records older than 24 hours, whatever the host's state.

The registration itself (hostname, key, email) is kept. When the server comes back, its first
ping finds no matching IP and gets a reply, the server calls `/update`, and the IP is
restored within about a minute. Nothing needs to be done by hand. A ping alone does not count
as being seen unless it comes from the IP on file, so packets from elsewhere cannot keep a
dead host's record alive.

At import every host was given `last_seen` = the import time, because the old system kept no
such history. So most of the roughly 26,000 imported hosts drop together, 90 days after
cutover, in one sweep. That is expected.

To see what is coming, use the "will drop in the next 7 days" query above. To keep a specific
host alive by hand (rarely a good idea), `UPDATE hosts SET last_seen = unixepoch() WHERE
hostname = 'alice';`.

## Backups and restores

The database is one file, but while the service runs, recent changes may live in the
`-wal` file next to it. Never back up with `cp` or `rsync` of `sandcats.db` alone while the
service is running: the copy can be missing changes or be corrupt.

Safe ways to take a backup while the service runs:

```sh
sqlite3 /var/lib/sandcats/sandcats.db ".timeout 5000" ".backup /path/to/backup/sandcats-$(date +%F).db"
# or
sqlite3 /var/lib/sandcats/sandcats.db ".timeout 5000" "VACUUM INTO '/path/to/backup/sandcats-$(date +%F).db'"
```

Both produce a single consistent file. Check one with
`sqlite3 <backup> "PRAGMA integrity_check; SELECT count(*) FROM hosts;"`.

The deployment plan includes a daily snapshot of the VM's disk. A disk snapshot is
crash-consistent, which SQLite recovers from, but a `.backup` file is simpler to inspect and
restore.

To restore:

```sh
sudo systemctl stop sandcats
cd /var/lib/sandcats
mkdir -p old && mv sandcats.db* old/           # keep the current files, including -wal and -shm
cp /path/to/backup/sandcats-YYYY-MM-DD.db sandcats.db
chown <service user>: sandcats.db              # same owner as before
sudo systemctl start sandcats
```

Remove or move the `-wal` and `-shm` files along with the old database, as above: a leftover
`-wal` file from a different database must not sit next to the restored one. Changes made
since the backup are lost, but IPs repair themselves: every running server's next ping
corrects its address within a minute. Registrations, email changes and admin actions since
the backup are not recovered.

## Importing from the legacy system

`tools/import-legacy.ts` converts a `mongoexport` of the old `userRegistrations` collection
into a new database. It was used once, at cutover; see `node tools/import-legacy.ts --help`
and the "Data migration" section of `plans/rewrite.md`. It refuses to overwrite an existing
database unless given `--force`.
