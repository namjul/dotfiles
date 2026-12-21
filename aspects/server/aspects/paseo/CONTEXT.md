# Paseo (homelab)

Runs [Paseo](https://paseo.sh/) via `[bootstrap.compose.paseo]`, extending `ghcr.io/getpaseo/paseo` with `Dockerfile` to install `mise` and put `/home/paseo/.local/share/mise/shims` on `PATH`. Global container tools (`pi`, `agy`, `gh`) are declared in `mise-config.toml` (deployed to `/home/paseo/.config/mise/config.toml`) and ensured on container start via `mise install -y` into the persistent `/home/paseo/.local/share/mise` volume. The container runs with isolated PID and mount namespaces, Docker's seccomp profile, `cap_drop: [ALL]`, `no-new-privileges`, and no access to `/run/docker.sock`, host `/root`, or `/etc/shadow`. It uses `network_mode: host` (with `PASEO_LISTEN=127.0.0.1:6767` behind Caddy and UFW allowing `1024:65535/tcp` on `tailscale0` only) so dev servers on any port are reachable at `https://<port>.paseo.homelab.xyz` over Tailscale via the `dns.conf` CoreDNS drop-in, Caddy wildcard TLS proxying to `DNS_SERVER_IP:<port>`, and the `homelab-https` Paseo tunnel provider plugin (`plugins/homelab-https/`).

Host state and projects live at **`$XDG_DATA_HOME/paseo`** (mounted at `/home/paseo`, including `.paseo`, `.pi`, `.gemini`, `.config/mise`, `.config/paseo/plugins/homelab-https`, and `agents/`). `mise.homelab.toml` merges `config.json` (`pluginsEnabled`, `plugins.homelab-https`, and `daemon.appendSystemPrompt`) into `$XDG_DATA_HOME/paseo/.paseo/config.json` in place without overwriting UI-managed Paseo settings. Caddy serves the web UI and WebSocket API at **`https://paseo.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`.

Gatus probes **`https://paseo.homelab.xyz/api/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/paseo.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

## First-run setup & verification

1. Populate `/root/.config/paseo/secrets.env` (`0600`) on the Pi with `PASEO_PASSWORD` and any API keys (`OPENROUTER_API_KEY`, `KAGI_API_TOKEN`, `XAI_API_KEY`), then re-run `mise run converge` (or restart the container). No credentials are committed to git.
2. Sign in to `agy` once inside the container: `ssh -t root@$SERVER 'docker exec -it paseo agy'`.
3. Sign in the container's pi to SilverBullet once; the token persists in the volume at `.pi/agent/mcp-auth.json`: `ssh -t root@$SERVER 'docker exec -it paseo pi mcp login silverbullet'`. Open the printed URL in a browser, tick only the spaces agents should reach, and paste the redirected `http://127.0.0.1:8976/callback?...` URL back (or run `ssh -L 8976:127.0.0.1:8976` first). The container is the only tenancy boundary: every paseo user and workspace shares this one connection.
4. Open `https://paseo.homelab.xyz/` (the internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`).
5. Optional remote pairing via Paseo's encrypted relay (for mobile or non-Tailscale clients): `ssh -t root@$SERVER 'docker exec -it paseo paseo daemon pair'`.
