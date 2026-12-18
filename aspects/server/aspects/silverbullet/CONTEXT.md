# SilverBullet (homelab)

Runs [SilverBullet](https://docs.silverbullet.md/Administration/Server) in Docker. Host data: **`$XDG_DATA_HOME/silverbullet`** (mounted at `/data`). Caddy serves it at **`https://silverbullet.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The app listens on `127.0.0.1:3000`.

Gatus probes **`https://silverbullet.homelab.xyz/`** via the drop-in at `$XDG_CONFIG_HOME/health/config/silverbullet.yaml` (source `health.yaml` in this aspect), following the redirect to `/.dashboard`.

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version is pinned in `mise.toml` (`SILVERBULLET_VERSION`) using the full variant (with bundled Chromium headless shell for the Runtime API, `sb` CLI, and full MCP tools). `compose.yaml` sets `init: true` and `shm_size: 256m` for headless Chromium.

The container runs with `PUID=1000` and `PGID=HOMELAB_GID` so the server process reads and writes the `homelab`-group host data directory (`2770`). Container DNS uses **`DNS_SERVER_IP`** and Caddy's internal root CA is exported to `$XDG_CONFIG_HOME/silverbullet/caddy-root.crt` (`homelab` group, `0640`) and mounted at `/etc/ssl/caddy/root.crt` with `SSL_CERT_DIR=/etc/ssl/certs:/etc/ssl/caddy` so SilverBullet trusts `https://auth.homelab.xyz` for Pocket ID OIDC (callback `https://silverbullet.homelab.xyz/.auth/central/oidc/callback`, configured in `/.dashboard`). On first visit to `https://silverbullet.homelab.xyz/`, SilverBullet launches its Setup Wizard to create the administrator account and initial space; no credentials are configured in this repository. The built-in MCP endpoint (`/.mcp`) is off by default and enabled in the Dashboard under **Settings -> APIs** (with runtimes managed under the **Runtimes** tab).

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
