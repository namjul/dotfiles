# RSS (homelab)

Declarative RSS/Atom reader (`server.ts`, `client.tsx`) running on Deno TypeScript and SQLite WAL, served tailnet-only at **`https://rss.homelab.xyz/`** (`127.0.0.1:8096`).

**Declarative catalog & source:** App source (`server.ts`, `client.tsx`) and `feeds.json` (`{ url, author, platform, topics }`) live in `git@git.homelab.xyz:rss.git` and auto-deploy to `$XDG_STATE_HOME/rss/` via `/root/.config/webhook/git-repos/rss`. Feeds reconcile into SQLite on `rss-web` startup; removing a URL soft-deactivates it (`active = 0`) without dropping historical items.

**Storage:**
- SQLite WAL database: `$XDG_DATA_HOME/rss/feeds.sqlite` (`2750`, group `homelab`) — covered by nightly `restic` backups.
- Runtime env: `$XDG_CONFIG_HOME/rss/` (`0700`).
- App checkout: `$XDG_STATE_HOME/rss/` (deployed by `/usr/local/lib/git-deploy` via `webhook`).

**Syncing & web UI (`rss-web.service`):** Single Deno service running a 30-minute background sync loop (conditional GET `ETag`/`Last-Modified`, `<link rel="alternate">` HTML feed discovery, read state preserved across upserts) plus Hono + React 19 / Ark UI / XState v6 UI bundled once in memory via `Deno.bundle`. Filtering (`author` / `platform` / `topics`, `age` / `velocity` slider, `All` / `Unread`, search) runs in memory over the newest 2,000 items. Supports desktop Vim navigation (`j`/`k`, `gg`/`G`, `Ctrl-d`/`Ctrl-u`, `Enter`/`o`, `m`/`e`, `u`, `r`, `ga`/`gp`/`gt`/`gu`, `v`, `/`, `?`) and mobile touch drawer.

**HTTP API:**
- `GET /healthz` — feed/item counts and sync health (probed by Gatus every 60s).
- `POST /api/items/:id/read` — `{ read: boolean }`.
- `POST /api/refresh` — `{ urls?: string[], force?: boolean }` (defaults to all active feeds; validates URLs against `feeds.json`).
- `GET /api/digest` — ready-to-send snapshot for `notify` (`since=24h`, `format=telegram-html|json`, `groupBy=topics|platform|author|none`, `unread=1`, `topic=...`, `platform=...`, `author=...`, `maxVelocity=...`, `limit=30`, `empty=204`; sets `X-Digest-Count` and `X-Digest-Shown`).

Example on `homelab` piping directly into `notify`:

```bash
curl -fsS "http://127.0.0.1:8096/api/digest?since=24h&format=telegram-html" \
  | /root/.config/notify/send.sh \
      --route digest \
      --title "RSS Digest" \
      --html \
      --button "Open RSS=https://rss.homelab.xyz/"
```

**Daily digest (`rss-digest.timer`):** Fires at `07:40` (`Europe/Vienna`, `Persistent=true`) and pipes `GET http://127.0.0.1:8096/api/digest?since=24h&unread=1&maxVelocity=10&empty=204` into `/root/.config/notify/send.sh --route digest --title "RSS Digest" --html --skip-empty --button "Open RSS=${RSS_APP_URL}"`.

## Deploy & operate

```bash
cd aspects/server
mise run converge
ssh root@$SERVER 'docker restart health'
mise run rss:sync
mise run rss:status
mise run health
```

## Related

- Server routing: `aspects/server/CONTEXT.md`
- Telegram notifications: `aspects/server/aspects/notify/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
