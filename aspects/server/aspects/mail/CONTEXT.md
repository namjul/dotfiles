# Mail (homelab)

Append-only Gmail IMAP backup into a local Maildir (`sync.ts`), local Maildir + SQLite FTS5 store & indexer (`store.ts`), automatic System One classification (`classify.ts`), and read-only web UI (`web.ts`, served at **`https://mail.homelab.xyz/`** behind Pocket ID OIDC). App source, specs (`classify.json`, `classify_eval.json`), and tests live in `git@git.homelab.xyz:mail.git` and auto-deploy to `$XDG_STATE_HOME/mail/` via `/root/.config/webhook/git-repos/mail`.

**Append-only guarantee:** `sync.ts` opens the Gmail mailbox with IMAP `EXAMINE` (read-only), reads raw messages via `BODY.PEEK[]`, writes atomically into Maildir (`tmp/` -> `new/`), and checkpoints `uidvalidity` + `last_uid` in `$XDG_DATA_HOME/mail/state/gmail.json` after every message. Deleting messages in Gmail never deletes local Maildir files, and `mail-web.service` has zero write permissions on the Maildir (its local `Done` state writes only to `index.sqlite`).

**Storage:**
- Maildir: `$XDG_DATA_HOME/mail/maildir/{cur,new,tmp}` (`2750`, group `homelab`) — automatically captured by daily `restic` backups to Synology.
- UID state (`gmail.json`): `$XDG_DATA_HOME/mail/state` (`0700`) — stored under `$XDG_DATA_HOME` so `restic` snapshots keep Maildir and UID cursor together.
- SQLite FTS5 index (`index.sqlite`): `$XDG_DATA_HOME/mail/index` (`2750`, group `homelab`) — rebuildable from Maildir (`mise run mail:index --rebuild`, preserving classifications and local `Done` dismissals across atomic rebuilds).
- Config & host-local secrets: `$XDG_CONFIG_HOME/mail/` (`0700`; not readable by `mail-web.service`).
- App checkout: `$XDG_STATE_HOME/mail/` (deployed by `/usr/local/lib/git-deploy` via `webhook`).

**Schedule & indexing:** Systemd timer `mail.timer` triggers `mail.service` every 15 minutes (`OnCalendar=*:0/15`, `RandomizedDelaySec=1m`, `Persistent=true`). `run.sh` acquires a non-blocking `flock` lock, runs `sync.ts` (bounded 10,000-UID windows, `1000` messages / `80 MB` cap per run, transient reconnect backoff), runs `store.ts` so newly synced mail is searchable immediately, and then runs `classify.ts` (non-fatal on transient API failures) for up to `MAIL_CLASSIFY_BATCH_LIMIT` (`100`) unclassified messages from the last `MAIL_CLASSIFY_WINDOW_DAYS` (`90`) days. Systemd timer `mail-digest.timer` (`07:35`) runs `digest.ts` read-only against `index.sqlite` and pipes deduplicated `Urgent` / `Action` / `Review` items (last `7d`, undismissed) plus a `24h` volume summary into `/root/.config/notify/send.sh --route digest --skip-empty`.

**Web UI (`mail-web.service`):** Hono (`web.ts`) + React 19 / Ark UI / XState v6 (`client.tsx`, bundled on demand via cached `Deno.bundle` and pre-cached in `ExecStartPre`) listening on `127.0.0.1:8095`, proxied by Caddy at `https://mail.homelab.xyz/` (bound to `DNS_SERVER_IP`, internal TLS). Authenticates against Pocket ID (`https://auth.homelab.xyz`), trusting Caddy's internal root CA via `DENO_CERT`. Provides separated Triage (`Urgent`, `Action`, `Review`, `Done`) and Archive category tabs, a `7d` / `30d` / `All` recency window, desktop split-pane list + reader with Vim keyboard navigation (`j`/`k`, `gg`/`G`, `e` Done/Undo, `u`, `t`, `/`, `gu`/`ga`/`gr`/`gd`/`gi`, `1`/`2`/`3`, `?`), touch-friendly mobile list/reader flow, sandboxed HTML rendering (`<iframe sandbox="">` with strict CSP `default-src 'none'; img-src data:; style-src 'unsafe-inline'`), on-demand attachment downloads, and collapsible Jev probability breakdowns.

**Classification (`classify.ts`):** Reads `classify.json` (adapted from `jlongster/classifications`, in `mail.git`) and calls OpenRouter's `/api/v1/systemone` endpoint (`typesafe/jev-1.16`) with hard Zero Data Retention enforcement (`provider: { zdr: true, data_collection: "deny" }`) and deterministic `0.70`/`0.15` confidence gating. Uses a host-local OpenRouter key at `/root/.config/mail/openrouter-key` (`0600`, covered by daily `restic` backups of `/root/.config`). Runs automatically inside `run.sh` for messages within the last 90 days, or manually via `mise run eval -- --openrouter` (in `mail.git`, 37 synthetic fixtures in `classify_eval.json`) and `mise run mail:classify -- --limit 100 --since-days 90`.

**Monitoring:** `$XDG_CONFIG_HOME/health/config/mail.yaml` defines both the `mail` external sync heartbeat (`45m` interval, pushed by `run.sh`) and the `mail-web` HTTPS probe (`https://mail.homelab.xyz/healthz`, `200`).

**Configuration:** Edit `MAIL_GMAIL_USER`, `MAIL_GMAIL_MAILBOX`, or session limits in `mise.toml`, then run `mise run converge`. Gmail credentials live in sops-encrypted `aspects/server/secrets/mail.yml` (`mail:set-secret` / `mail:push-secrets`). Pocket ID OIDC credentials stay host-local in `/root/.config/mail/oidc.env` (`0600`, covered by daily `restic` backups of `/root/.config`).

## Deploy & initialize

```bash
cd aspects/server
mise run mail:set-secret     # once: encrypts Gmail App Password into secrets/mail.yml (commit it)
mise run converge
ssh root@$SERVER 'docker restart health'
mise run mail:push-secrets   # installs /root/.config/mail/password
mise run mail:list-folders   # verify exact Gmail All Mail folder name
mise run mail:run            # trigger sync + incremental index
mise run mail:index          # run standalone index catch-up (pass --rebuild to rebuild from scratch)
mise run mail:status         # inspect Maildir count, indexed count, UID state, and disk usage
mise run health
```

## Pocket ID OIDC setup (host-local)

1. In Pocket ID (`https://auth.homelab.xyz`), create a confidential OIDC client named `mail` with callback URL `https://mail.homelab.xyz/callback` (optionally restrict **Allowed User Groups** to `admins`).
2. On the Pi (`ssh root@$SERVER`), write `/root/.config/mail/oidc.env` (`0600`) and restart `mail-web.service` (`/root/.config/mail/env` already supplies `OIDC_ISSUER`, `OIDC_REDIRECT_URI`, `OIDC_AUTH_EXTERNAL_URL`, and `OIDC_SCOPES`):

```bash
install -d -m 700 /root/.config/mail
(
  umask 077
  cat > /root/.config/mail/oidc.env <<EOF
OIDC_CLIENT_ID=<client-id>
OIDC_CLIENT_SECRET=<client-secret>
OIDC_AUTH_SECRET=$(od -An -tx1 -N 32 /dev/urandom | tr -dc a-f0-9)
EOF
)
systemctl restart mail-web.service
```

## OpenRouter ZDR key (host-local)

`classify.ts` enforces `provider: { zdr: true, data_collection: "deny" }` on all `openrouter.ai` requests (failing closed if ZDR is unavailable). Install the API key from your laptop's `fnox` store without writing it to disk locally:

```sh
fnox get OPENROUTER_API_KEY | ssh root@homelab 'umask 077 && cat > /root/.config/mail/openrouter-key'
```

## Operations

```bash
mise run mail:run            # trigger an immediate sync + index via systemd
mise run mail:index          # run incremental SQLite indexing (--rebuild for full rebuild)
mise run mail:classify       # classify up to 100 newest unclassified emails (--limit, --since-days, --model, --reclassify, --dry-run)
mise run mail:status         # show Maildir count, indexed count, disk usage, UID state, and recent logs
mise run mail:list-folders   # list IMAP folders exposed by Gmail and verify selected mailbox
mise run aspect:logs mail    # follow mail.service logs
mise run aspect:logs mail-web # follow mail-web.service logs
```

## Related

- Server routing: `aspects/server/CONTEXT.md`
- Pocket ID OIDC clients: `aspects/server/aspects/pocketid/CONTEXT.md`
- Daily Synology backups: `aspects/server/aspects/backup/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
