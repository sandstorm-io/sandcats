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

Until cutover the VM holds a copy of the certificate from the old server (expires
2027-01-29). After cutover, when `sandcats.io` points at this VM:

```sh
sudo certbot certonly --webroot -w /var/lib/sandcats/acme-webroot -d sandcats.io \
  --deploy-hook 'install -m 644 "$RENEWED_LINEAGE/fullchain.pem" /etc/sandcats/tls/fullchain.pem && install -m 640 -g sandcats "$RENEWED_LINEAGE/privkey.pem" /etc/sandcats/tls/privkey.pem && systemctl reload sandcats'
sudo certbot renew --dry-run
```

Debian's certbot package installs a systemd timer that renews automatically. The deploy hook
copies the new files to where the service reads them and sends it SIGHUP.

## Cutover from the 2015 deployment (one time)

Old primary: `sandcats1` (104.197.28.173, reserved address `sandcats1`). Old secondary:
`sandcats2` (107.178.211.241).

1. **Retire the secondary, at least a day ahead.** In Cloudflare, zone `sandstorm.io`, change
   the A record `sandcats-ns2` to 104.197.28.173. A day later, stop `sandcats2`. It serves a
   replica of the old database and must not be answering queries after cutover.
2. **Rehearse.** Export and import as in step 4 without stopping anything, then compare DNS:
   ```sh
   node tools/compare-dns.ts --old 104.197.28.173 --new <vm address> --queries <file>
   ```
   Expected differences only: stale `_acme-challenge` TXT records (not imported), `kenton`,
   `albayt`, and hosts whose address changed in between.
3. **Stop writes on the old server:** `ssh sandcats.io sudo systemctl stop sandcats`. PowerDNS
   keeps answering queries.
4. **Export and import.**
   ```sh
   ssh sandcats.io 'mongoexport --db sandcats_mongo --collection userRegistrations' > users.json
   node tools/import-legacy.ts --input users.json --output sandcats.db --on-invalid=skip
   ssh kenton@<vm> 'sudo systemctl stop sandcats'
   cat sandcats.db | ssh kenton@<vm> 'sudo rm -f /var/lib/sandcats/sandcats.db-wal /var/lib/sandcats/sandcats.db-shm && sudo install -m 640 -o sandcats -g sandcats /dev/stdin /var/lib/sandcats/sandcats.db && sudo systemctl start sandcats'
   ssh kenton@<vm> 'cd /opt/sandcats && sudo -u sandcats node tools/admin.ts clear-ip kenton --note "address was NULL in the old DNS"'
   ```
   `--on-invalid=skip` leaves out `albayt`, whose old registration has no email address.
5. **Move the address.**
   ```sh
   gcloud compute instances delete-access-config sandcats1 --project sandstorm-io --zone us-central1-a --access-config-name "<name>"
   gcloud compute instances delete-access-config sandcats3 --project sandstorm-io --zone us-central1-a --access-config-name "<name>"
   gcloud compute instances add-access-config sandcats3 --project sandstorm-io --zone us-central1-a --address 104.197.28.173
   ```
   (`gcloud compute instances describe` shows each access config's name.) `sandcats1` is left
   with no external address; give it an ephemeral one if SSH access is still wanted.
6. **Verify.** DNS from outside for a sample of live hosts; `journalctl -u sandcats -f` on the
   new VM should show matching pings producing nothing, `api.update` and `api.acme-challenge`
   lines with status 200, and no errors.
7. **Certificate.** Run the certbot commands above.
8. **Real-client checks**, as listed in `plans/rewrite.md` under Testing.

**Rollback:** move the address back to `sandcats1` (the reverse of step 5) and
`sudo systemctl start sandcats` there.

**Afterwards:** stop `sandcats1`; a month later delete `sandcats1` and `sandcats2` and release
the addresses `sandcats2` and `sandcats-dev`.
