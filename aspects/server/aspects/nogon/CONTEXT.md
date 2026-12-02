# Nogon (homelab)

Runs [Nogon](https://github.com/asciimoo/nogon) (private personal search) in Docker. Host data: **`$XDG_DATA_HOME/nogon`**. Caddy serves it at **`https://nogon.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The app listens on `127.0.0.1:4433`.

Gatus probes **`https://nogon.homelab.xyz/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/nogon.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version is pinned in `mise.toml`. Bump `NOGON_VERSION`, then run `mise run converge`.

The `nogon` container receives the `homelab` group through `HOMELAB_GID` so the non-root image user can read and write the host data directory. Access is tailnet-only through Caddy; optional `app.access_token` can be set later in the web Settings UI or in `$XDG_DATA_HOME/nogon/config.yml`.

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.