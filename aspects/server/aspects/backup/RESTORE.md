# Backup inspect & restore (homelab)

Runbook for browsing snapshots, restoring individual files/aspects, and recovering onto a replacement Pi from the Synology restic repository.

## Shell helper on the Pi

SSH into the Pi (`ssh root@homelab`) and load the backup environment once in your shell session:

```bash
set -a
. /root/.config/backup/env
set +a
alias r='/root/.local/bin/mise exec restic -- restic -o "sftp.args=-F $BACKUP_SSH_CONFIG"'
```

## Browse & read inside a backup (read-only)

```bash
r snapshots                                             # list snapshot IDs, timestamps, and paths
r ls latest /root/.local/share/silverbullet             # list files in a snapshot path
r find "*actualbudget*"                                 # search filenames across all snapshots
r diff <old-id> <new-id>                                # compare two snapshots
r dump latest /root/.config/paseo/secrets.env           # print a single file to stdout
```

## Restore a specific file or aspect

Always restore into a staging directory (`/tmp/restore`) first, verify the files, and stop the owning service before overwriting live state (especially SQLite-backed services like `anki`, `actualbudget`, `beszel`, or `health`).

```bash
r restore latest --target /tmp/restore --include /root/.local/share/anki

# Inspect /tmp/restore/root/.local/share/anki, then copy into place:
docker stop anki
cp -a /tmp/restore/root/.local/share/anki/. /root/.local/share/anki/
docker start anki
rm -rf /tmp/restore
```

Use a specific snapshot ID instead of `latest` to recover an older point in time.

## Full disaster recovery (new Pi / replaced SD card)

1. Provision the replacement Pi from the laptop (`aspects/server/`):

```bash
mise run local:prepare
mise run converge
mise run tailscale:join
```

2. Push the saved Synology SSH key and restic repository password from `secrets/backup.yml` to the new Pi and verify access:

```bash
mise run backup:push-secrets
mise run backup:snapshots
```

3. SSH into the Pi (`ssh root@homelab`), stop running containers and Caddy, restore to `/tmp/restore`, and copy back the data and host-local configs:

```bash
docker stop $(docker ps -q) 2>/dev/null || true
systemctl stop caddy

set -a
. /root/.config/backup/env
set +a
/root/.local/bin/mise exec restic -- restic -o "sftp.args=-F $BACKUP_SSH_CONFIG" restore latest --target /tmp/restore

# Copy all aspect data (skipping mise toolchains and stale sockets)
for d in /tmp/restore/root/.local/share/*; do
  name="$(basename "$d")"
  [ "$name" = mise ] && continue
  cp -a "$d" /root/.local/share/
done
rm -rf /root/.local/share/beszel/socket/*

# Copy host-local configs not tracked in git
cp -a /tmp/restore/root/.config/paseo/secrets.env /root/.config/paseo/ 2>/dev/null || true
cp -a /tmp/restore/root/.config/syncthing/. /root/.config/syncthing/ 2>/dev/null || true

rm -rf /tmp/restore
```

4. Re-converge from the laptop to restart Caddy and all Docker Compose stacks cleanly:

```bash
mise run converge
mise run health
```
