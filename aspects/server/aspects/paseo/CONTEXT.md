# Paseo (homelab)

Runs [Paseo](https://paseo.sh/) via `[bootstrap.compose.paseo]`, extending `ghcr.io/getpaseo/paseo` with `Dockerfile` to bake `pi` (`@earendil-works/pi-coding-agent`), `agy` (Antigravity CLI), and `mise` (with `/home/paseo/.local/share/mise/shims` on `PATH`) into `/usr/local/bin`. The container runs with isolated PID, mount, and network namespaces, Docker's seccomp profile, `no-new-privileges`, and no access to `/run/docker.sock`, host `/root`, `/etc/shadow`, or host `127.0.0.1`.

Host state lives at **`$XDG_DATA_HOME/paseo/home`** (mounted at `/home/paseo`, including `.paseo`, `.pi`, and `.gemini`) and project workspaces at **`$XDG_DATA_HOME/paseo/workspace`** (mounted at `/workspace`). `mise.homelab.toml` merges `config.json` (`daemon.appendSystemPrompt`) into `$XDG_DATA_HOME/paseo/home/.paseo/config.json` in place without overwriting UI-managed Paseo settings. Caddy serves the web UI and WebSocket API at **`https://paseo.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The container publishes `127.0.0.1:6767`.

Gatus probes **`https://paseo.homelab.xyz/api/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/paseo.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

## First-run setup & verification

1. Populate `/root/.config/paseo/secrets.env` (`0600`) on the Pi with `PASEO_PASSWORD` and any API keys (`OPENROUTER_API_KEY`, `KAGI_API_TOKEN`, `XAI_API_KEY`), then re-run `mise run converge` (or restart the container). No credentials are committed to git.
2. Sign in to `agy` once inside the container: `ssh -t root@$SERVER 'docker exec -it paseo agy'`.
3. Open `https://paseo.homelab.xyz/` (the internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`).
4. Optional remote pairing via Paseo's encrypted relay (for mobile or non-Tailscale clients): `ssh -t root@$SERVER 'docker exec -it paseo paseo daemon pair'`.
