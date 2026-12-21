# Mail (homelab)

Hourly append-only Gmail IMAP backup into a local Maildir using a Deno TypeScript retriever (`sync.ts`, `imapflow` + atomic Maildir delivery).

**Append-only guarantee:** `sync.ts` opens the Gmail mailbox with IMAP `EXAMINE` (read-only), reads raw messages via `BODY.PEEK[]`, writes atomically into Maildir (`tmp/` -> `new/`), and checkpoints `uidvalidity` + `last_uid` in `$XDG_DATA_HOME/mail/state/gmail.json` after every message. Deleting messages in Gmail never deletes local Maildir files.

**Storage:**
- Maildir: `$XDG_DATA_HOME/mail/maildir/{cur,new,tmp}` (`2750`, group `homelab`) — automatically captured by daily `restic` backups to Synology and readable by future containers in group `homelab`.
- UID state (`gmail.json`): `$XDG_DATA_HOME/mail/state` (`0700`) — stored under `$XDG_DATA_HOME` so `restic` snapshots keep Maildir and UID cursor together.
- Config & host-local secrets: `$XDG_CONFIG_HOME/mail/` (`0700`).

**Schedule & pacing:** Systemd timer `mail.timer` triggers `mail.service` hourly (`RandomizedDelaySec=2m`, `Persistent=true`). `run.sh` acquires a non-blocking `flock` lock so overlapping runs exit cleanly. `sync.ts` queries UIDs in bounded 10,000-UID windows (avoiding Gmail's EOF drops on monolithic `FETCH 1:*` scans), retries transient TLS/IMAP drops with bounded backoff from the checkpointed UID, and caps each session at `MAIL_MAX_MESSAGES_PER_SESSION` (`1000`) and `MAIL_MAX_BYTES_PER_SESSION` (`80000000`, ~80 MB — above Gmail's 50 MB max message size, <= 1.92 GB/day across 24 runs to stay under Gmail's ~2.5 GB/day IMAP bandwidth cap during initial backfill). Steady-state runs check `UIDNEXT` and finish in under a second when up to date.

**Monitoring:** Gatus external endpoint (`homelab_mail`) deployed to `$XDG_CONFIG_HOME/health/config/mail.yaml` with a `2h` heartbeat interval and an auto-generated host-local bearer token at `/root/.config/mail/gatus-token`. On every run, `run.sh` pushes success or failure to `http://127.0.0.1:8085/api/v1/endpoints/homelab_mail/external`, surfaced by `mise run health`.

**Configuration:** Edit `MAIL_GMAIL_USER`, `MAIL_GMAIL_MAILBOX`, or session limits in `mise.toml`, then run `mise run converge`. The Gmail App Password is stored sops-encrypted in `aspects/server/secrets/mail.yml` and pushed to `/root/.config/mail/password` (`0600`) by `mise run mail:push-secrets`.

## Deploy & initialize

```bash
cd aspects/server
mise run mail:set-secret     # once: encrypts Gmail App Password into secrets/mail.yml (commit it)
mise run converge
ssh root@$SERVER 'docker restart health'
mise run mail:push-secrets   # decrypts secrets/mail.yml and installs /root/.config/mail/password
mise run mail:list-folders   # verify exact Gmail All Mail folder name (update MAIL_GMAIL_MAILBOX if localized)
mise run mail:run            # trigger first batch and print journal output
mise run mail:status         # inspect Maildir message count, UID state, and disk usage
mise run health
```

## Operations

```bash
mise run mail:run            # trigger an immediate sync via systemd
mise run mail:status         # show Maildir message count, disk usage, UID state, and recent logs
mise run mail:list-folders   # list IMAP folders exposed by Gmail and verify selected mailbox
mise run aspect:logs mail    # follow mail.service logs
```

## Related

- Server routing: `aspects/server/CONTEXT.md`
- Daily Synology backups: `aspects/server/aspects/backup/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
