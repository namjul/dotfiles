# Backup (homelab)

Daily encrypted, deduplicated backups of the Pi to the Synology NAS over LAN SFTP using [restic](https://restic.net/). `restic` is installed on the Pi via `mise.homelab.toml` (also deployed to `$XDG_CONFIG_HOME/mise/conf.d/backup.toml`).

**Scope:** Full `$XDG_DATA_HOME` (`/root/.local/share`) and `$XDG_CONFIG_HOME` (`/root/.config`), with no exclusions.

**Schedule:** Systemd timer `backup.timer` triggers `backup.service` daily at `03:00` (+ up to 15m jitter, `Persistent=true`). Each run executes `restic backup`, `restic forget --prune` (7 daily, 4 weekly, 6 monthly by default), and `restic check` (plus `--read-data-subset=5%` on Sundays).

**Monitoring:** Gatus external endpoint (`homelab_backup`) deployed to `$XDG_CONFIG_HOME/health/config/backup.yaml` with a `27h` heartbeat interval and an auto-generated host-local bearer token at `/root/.config/backup/gatus-token`. On every run, `run.sh` pushes success or failure to `http://127.0.0.1:8085/api/v1/endpoints/homelab_backup/external`, surfaced by `mise run health`.

**Configuration:** Edit `BACKUP_SYNOLOGY_HOST`, `BACKUP_SYNOLOGY_PORT`, `BACKUP_SYNOLOGY_USER`, `BACKUP_SYNOLOGY_PATH`, and retention vars in `mise.toml`, then run `mise run converge`. Backup credentials (`public_key`, `private_key`, `restic_password`) are stored sops-encrypted in `aspects/server/secrets/backup.yml` (encrypted with the repo-root age key) and pushed to `/root/.config/backup/{id_ed25519,id_ed25519.pub,password}` (`0600`) on the Pi by `mise run backup:push-secrets`. The Gatus heartbeat token (`/root/.config/backup/gatus-token`) stays host-local on the Pi.

## Synology setup (one-time)

1. In DSM: **Control Panel -> File Services -> FTP -> Enable SFTP service** (confirm port matches `BACKUP_SYNOLOGY_PORT`).
2. Create a shared folder for backups (e.g. `backup`) and a dedicated non-admin user (matching `BACKUP_SYNOLOGY_USER`) with read/write permission on that shared folder and SFTP access.
3. Enable User Home service (or ensure `~/.ssh/authorized_keys` is enabled for the backup user) so SSH key login works for SFTP.

## Deploy & initialize

```bash
cd aspects/server
mise run backup:keygen       # once: generates secrets/backup.yml (commit it) and prints pubkey for Synology
mise run converge
ssh root@$SERVER 'docker restart health'
mise run backup:push-secrets # decrypts secrets/backup.yml and installs creds on the Pi
mise run backup:init         # verifies SFTP and runs restic init on Synology
mise run backup:run          # takes the first backup
mise run health
```

On a replacement Pi (where `secrets/backup.yml` and the Synology repo already exist), only `mise run converge` and `mise run backup:push-secrets` are needed before restoring.

## Operations

```bash
mise run backup:run          # trigger an immediate backup via systemd
mise run backup:snapshots    # list snapshots stored on the Synology
mise run aspect:log backup   # follow backup.service logs
```

For inspecting backups, restoring individual aspects, and full disaster recovery, see `RESTORE.md`.

## Related

- Inspect & restore runbook: `aspects/server/aspects/backup/RESTORE.md`
- Server routing: `aspects/server/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
- Offline recovery: `docs/homelab-recovery.md`
