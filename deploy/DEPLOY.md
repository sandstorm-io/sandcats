# Deployment

How the production VM is set up, how to deploy a new version, and the one-time cutover from
the 2015 deployment. Day-to-day administration is in `OPERATIONS.md`.

## The VM

| | |
|---|---|
| GCP project | `sandstorm-io` |
| Instance | `sandcats3`, `e2-micro`, zone `us-central1-a`, Debian 13 |
| Network tags | `dns`, `dev`, `http` (existing firewall rules for 53, 8080, 80, 443) |
| Disk snapshots | resource policy `sandcats-daily`, daily, kept 14 days |
| Service user | `sandcats` |
| Code | `/opt/sandcats` (owned by root) |
| Config | `/etc/sandcats/config.json` (root:sandcats, mode 640; holds the SendGrid key) |
| TLS files | `/etc/sandcats/tls/fullchain.pem`, `privkey.pem` |
| Database | `/var/lib/sandcats/sandcats.db` |
| Unit | `/etc/systemd/system/sandcats.service` (copy of `deploy/sandcats.service`) |

Set up once, as follows:

- Packages: `sqlite3 certbot unattended-upgrades dnsutils` from Debian, `nodejs` 26 from the
  NodeSource apt repository (`/etc/apt/sources.list.d/nodesource.list`, pinned in
  `/etc/apt/preferences.d/nodejs`).
- `/etc/apt/apt.conf.d/52sandcats` lets unattended-upgrades install NodeSource updates and
  reboot at 09:30 UTC when an update needs it. A Node update takes effect at the next restart
  of the service.
- `bindAddress` in the config is the VM's internal address (10.240.0.6), not `0.0.0.0`,
  because systemd-resolved already holds port 53 on loopback. GCE delivers traffic for the
  external address to the internal one, so this does not change when the external address
  does.

## Deploying a new version

From a checkout, with the tests passing:

```sh
git archive HEAD | ssh kenton@<vm> 'sudo tar x -C /opt/sandcats && cd /opt/sandcats && sudo npm ci --omit=dev && sudo systemctl restart sandcats'
ssh kenton@<vm> 'systemctl is-active sandcats; sudo journalctl -u sandcats -n 5 --no-pager'
```

A restart takes about a second. The `started` log line lists the ports and the number of
registered hosts.

## The server's own certificate

Issued by certbot with the webroot method, set up once like this (certbot's account was
registered without an email address):

```sh
sudo certbot certonly --agree-tos --register-unsafely-without-email --webroot -w /var/lib/sandcats/acme-webroot -d sandcats.io \
  --deploy-hook 'install -m 644 "$RENEWED_LINEAGE/fullchain.pem" /etc/sandcats/tls/fullchain.pem && install -m 640 -g sandcats "$RENEWED_LINEAGE/privkey.pem" /etc/sandcats/tls/privkey.pem && systemctl reload sandcats'
sudo certbot renew --dry-run
```

Debian's certbot package installs a systemd timer that renews automatically. The deploy hook
copies the new files to where the service reads them and sends it SIGHUP.

## Cutover from the 2015 deployment (done 2026-12-06)

Kept as a record. The old primary was `sandcats1` (Meteor, MongoDB, MySQL, PowerDNS, nginx) on
104.197.28.173; the old secondary was `sandcats2` on 107.178.211.241.

What was done, in order:

1. `sandcats2` was stopped. It served a replica of the old database.
2. The old app on `sandcats1` was stopped, `userRegistrations` exported with `mongoexport`,
   converted with `tools/import-legacy.ts --on-invalid=skip` and installed on `sandcats3`.
   One registration (`albayt`) had no email address and was not imported.
   `tools/compare-dns.ts` against the old server showed only expected differences.
3. The reserved address 104.197.28.173 was moved from `sandcats1` to `sandcats3` by deleting
   and re-adding access configs. It took about a minute before the address answered again.
4. certbot was set up as described above.
5. A stock Sandstorm install on a throwaway VM registered a name, obtained a Let's Encrypt
   certificate, followed an address change and recovered its name with a new key.

Two things found on the day:

- **Nameserver glue.** The `.io` registry holds address records for the nameserver names
  (they are under `.io` themselves), separate from the A records in the `sandstorm.io` zone.
  The one for `sandcats-ns2.sandstorm.io` still pointed at `sandcats2`, and cannot be edited
  because Cloudflare Registrar, which holds `sandstorm.io`, has no interface for it. So
  `sandcats.io` is now delegated (at Porkbun) to `sandcats-ns1.sandstorm.io` alone, whose
  registry address is 104.197.28.173. **That address must not change** without first
  re-delegating `sandcats.io` to a nameserver name whose address can be set.
- **Challenge clearing.** Sandstorm clears its ACME challenge records before the second of
  its two challenges has been checked, which only worked because PowerDNS served deleted
  records from cache. See `txtClearGraceSeconds` in `src/config.ts`.

**Afterwards:** `sandcats1` and `sandcats2` are stopped. Once nothing is expected from them
(a month), delete both and release the addresses `sandcats2` and `sandcats-dev`.
