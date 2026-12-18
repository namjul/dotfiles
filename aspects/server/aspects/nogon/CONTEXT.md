# Nogon (homelab)

Runs [Nogon](https://github.com/asciimoo/nogon) (private personal search) in Docker. Host data: **`$XDG_DATA_HOME/nogon`**. Caddy serves it at **`https://nogon.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The app listens on `127.0.0.1:4433`.

Gatus probes **`https://nogon.homelab.xyz/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/nogon.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version is pinned in `mise.toml`. Bump `NOGON_VERSION`, then run `mise run converge`.

The `nogon` container receives the `homelab` group through `HOMELAB_GID` so the non-root image user can read and write the host data directory. Container DNS uses **`DNS_SERVER_IP`** and Caddy's internal root CA is exported to `$XDG_CONFIG_HOME/nogon/caddy-root.crt` (`homelab` group, `0640`) and mounted at `/etc/ssl/caddy/root.crt` with `SSL_CERT_DIR=/etc/ssl/certs:/etc/ssl/caddy` so Nogon trusts `https://auth.homelab.xyz` for Pocket ID OIDC (`NOGON__SERVER__OAUTH__OIDC__*` in `compose.yaml`, callback `https://nogon.homelab.xyz/api/oauth/callback?provider=oidc`). Populate host-local `/root/.config/nogon/secrets.env` (`0600`) with `NOGON__SERVER__OAUTH__OIDC__CLIENT_ID` and `NOGON__SERVER__OAUTH__OIDC__CLIENT_SECRET` before converging; no credentials are committed to this repository.

SilverBullet's `memex` space (`$XDG_DATA_HOME/silverbullet/memex`) is mounted read-only at `/watch/memex` so Nogon can watch and index personal notes via **Settings -> Local files -> Watched directories** (`path: /watch/memex`, `label: memex`, `user: nam`, `filetypes: md, txt`, `delete_on_remove: true`).

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.

## Ideas

- Periodic `nogon import rss` loop (systemd timer) over a curated list of RSS/Atom feed URLs (`--label rss`) to build a searchable full-text feed archive.