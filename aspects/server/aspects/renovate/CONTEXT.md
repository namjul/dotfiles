# Renovate (homelab)

Daily self-hosted [Renovate](https://docs.renovatebot.com/) check running on the Pi via `ghcr.io/renovatebot/renovate` (`renovate.timer` -> `renovate.service`) in read-only local mode (`platform: "local"`, `dryRun: "lookup"`). Scans the deployed server manifests synced to `$XDG_DATA_HOME/renovate/source` by `mise run converge` and renders the JSON report into a static page served by Caddy at `https://renovate.homelab.xyz/` (raw report at `https://renovate.homelab.xyz/report.json`). Everything lives inside `aspects/server/aspects/renovate/` — no repo-root `renovate.json`, no git clone, and no GitHub token required.

**Schedule:** Systemd timer `renovate.timer` triggers `renovate.service` daily at `06:00` (+ up to 15m jitter, `Persistent=true`). The container runs as `1000:HOMELAB_GID` with `--cap-drop ALL`, `no-new-privileges`, a read-only mount of `$XDG_DATA_HOME/renovate/source`, and exits after each run (no idle memory footprint). Persistent cache lives at `$XDG_CACHE_HOME/renovate`; rendered site lives at `$XDG_DATA_HOME/renovate/www`.

**Scope:** Configured directly in `config.js` (`requireConfig: "ignored"`): tracks `mise` (`[tools]`), `docker-compose`, `dockerfile`, and `# renovate: datasource=... depName=...` annotations above `[vars]` in `**/mise.toml`. `[tasks.bootstrap]` in `aspects/server/mise.toml` syncs `mise.toml`, `mise.*.toml`, `compose.yaml`, and `Dockerfile` (excluding `archive/`, `secrets/`, and `.mise/`) into `$XDG_DATA_HOME/renovate/source` on every converge. Unpinned `latest` tags (such as `PASEO_VERSION = "latest"`) are ignored until pinned.

**Monitoring:** Gatus external endpoint (`homelab_renovate`) deployed to `$XDG_CONFIG_HOME/health/config/renovate.yaml` with a `27h` heartbeat interval and an auto-generated host-local bearer token at `/root/.config/renovate/gatus-token`. On every run, `run.sh` pushes success or failure to `http://127.0.0.1:8085/api/v1/endpoints/homelab_renovate/external`, surfaced by `mise run health`.

**Optional GitHub rate-limit token:** Public lookups (`github-tags`, `mise` tools) work unauthenticated (60 GitHub API req/hr, cached in `$XDG_CACHE_HOME/renovate`). If you ever hit GitHub API rate limits, drop a read-only `GITHUB_COM_TOKEN=...` line into `/root/.config/renovate/token.env` (`0600`) on the Pi; `run.sh` passes it when present.

## Deploy

```bash
cd aspects/server
mise run converge
ssh root@$SERVER 'docker restart health'
mise run renovate:run
mise run health
```

## Operations

```bash
mise run renovate:run            # trigger an immediate scan and refresh renovate.homelab.xyz
mise run aspect:logs renovate    # follow renovate.service logs
```

## Related

- Renovate config: `aspects/server/aspects/renovate/config.js`
- Server routing: `aspects/server/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
