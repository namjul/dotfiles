# changedetection.io (homelab)

Runs [changedetection.io](https://changedetection.io/) in Docker (`ghcr.io/dgtlmoon/changedetection.io`, pinned by `CHANGEDETECTION_VERSION` in `mise.toml`) for web page change monitoring using its built-in HTTP fetcher (no headless browser sidecar). Host data lives at **`$XDG_DATA_HOME/changedetection`** (mounted at `/datastore`, backed up nightly by `backup`) and is intentionally unowned by converge so watches and notification settings are managed in the web UI or API.

Caddy serves the web UI tailnet-only at **`https://changedetection.homelab.xyz/`** (`changedetection.caddy`), proxying to `127.0.0.1:8097` (container port `5000`). Gatus probes the endpoint via `$XDG_CONFIG_HOME/health/config/changedetection.yaml`.

## Deploy

```bash
cd aspects/server
mise run converge
```

## Notifications

Reuse the homelab Telegram bot credentials from `/root/.config/notify/telegram-token` and `/root/.config/notify/routes.json` in **Settings -> Notifications** using an Apprise URL (never commit tokens to the repo):

```text
tgram://<bot-token>/<chat-id>/?format=html&preview=no
```

Set **Notification format** to `HTML` (and leave individual watches on `System default`): `changedetection.io` unconditionally wraps `tgram://` diffs in `<b>` and `<s>` tags, which appear literally if `format=text` is used. Append `&topic=<thread-id>` if routing to a Telegram forum topic.

## Verify

```bash
getent hosts changedetection.homelab.xyz
curl -sk -o /dev/null -w '%{http_code}\n' https://changedetection.homelab.xyz/
mise run health
```

## Related

- Server routing: `aspects/server/CONTEXT.md`
- Telegram bot credentials: `aspects/server/aspects/notify/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
