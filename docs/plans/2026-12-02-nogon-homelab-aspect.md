# Nogon homelab server aspect

## Summary

Add a `nogon` server aspect that deploys [asciimoo/nogon](https://github.com/asciimoo/nogon) (private personal search engine, formerly Hister) on the homelab Pi via `mise bootstrap` and Docker Compose. After `mise run converge` from `aspects/server`, operators on the tailnet reach the Nogon web UI, indexing endpoints, and MCP endpoint (`POST /mcp`) at `https://nogon.homelab.xyz/` with persistent index and database storage under `$XDG_DATA_HOME/nogon`.

## Proposed decisions

- **Deployment runtime: Docker Compose via `[bootstrap.compose.nogon]` using the official `ghcr.io/asciimoo/nogon` image.** Upstream publishes multi-arch (`amd64` and `arm64`) non-root (`UID/GID 65532`) OCI images, matching the existing `aspects/server/aspects/actualbudget/mise.toml` pattern. A host binary with a systemd unit (like `aspects/server/aspects/proxy/mise.toml`) is rejected to avoid managing Go/binary releases and updates manually on the Pi.
- **Image tag pinning: pin `NOGON_VERSION = "v0.22.0"` rather than `:latest`.** Matches `ACTUAL_VERSION`, `SYNCTHING_VERSION`, and `ANKI_VERSION` so upgrades are explicit commits followed by `mise run converge`. `v0.22.0` is the latest release on `https://github.com/asciimoo/nogon/releases` and has verified `linux/amd64` and `linux/arm64` manifests in `ghcr.io/asciimoo/nogon:v0.22.0`.
- **Hostname: `nogon.homelab.xyz` bound to `DNS_SERVER_IP`.** Matches the naming convention of `anki.homelab.xyz` and `proxy.homelab.xyz`, keeps traffic tailnet-only via Caddy `bind {{ vars.DNS_SERVER_IP }}` with `tls internal`, and resolves through CoreDNS in `aspects/server/aspects/dns/Corefile`.
- **Host port: `127.0.0.1:4433:4433`.** Uses Nogon's default port (`4433`), avoids collisions with existing loopback backends (`5006`, `8080`, `8085`, `8090`, `8384`), and requires no UFW rule changes because Caddy terminates HTTPS on `443`.
- **Access model: single-user private mode on the tailnet with no committed access token.** Keeps `app.public` at its default (`false`) and relies on tailnet isolation at the Caddy seam, matching `aspects/server/aspects/actualbudget/CONTEXT.md` and `aspects/server/aspects/proxy/CONTEXT.md`. Operators can still configure non-env-locked settings or set `app.access_token` later in the web Settings UI (persisted in `/nogon/data/config.web.yml`) or in `/nogon/data/config.yml`.
- **Storage and permissions: `$XDG_DATA_HOME/nogon` (`/root/.local/share/nogon`) with group `homelab`, mode `2770`, and container `group_add: ["${HOMELAB_GID:?}"]`.** Allows the non-root container (`65532:65532`) to read and write `/nogon/data` while preserving host `root:homelab` access, identical to `aspects/server/aspects/actualbudget/compose.yaml`.
- **Health monitoring: per-aspect Gatus drop-in (`health.yaml`) rather than editing `aspects/server/mise.toml`.** Commit `df340dd1` (`create(server): replace bash smoke health with Gatus aspect`) replaced the per-aspect bash smoke checks in `[tasks.health]` with a Gatus API query against `https://health.homelab.xyz/api/v1/endpoints/statuses`. Dropping `/root/.config/health/config/nogon.yaml` from the `nogon` aspect registers continuous HTTPS probing of `https://nogon.homelab.xyz/health` automatically.

## What to change and why

Rebase `create/server-nogon` onto `master` (`df340dd1`) first so the Gatus `health` aspect and per-aspect drop-in layout are present. The `nogon` server aspect is a self-contained module whose interface to the host is the standard `aspects/server` bootstrap seam: a `.mise/conf.d/` folder fragment that declares its Caddy route, Gatus probe drop-in, XDG paths, `compose.env`, and `[bootstrap.compose.nogon]` unit.

1. **Aspect configuration and container definition exist at `aspects/server/aspects/nogon/`.** Create `mise.toml`, `compose.yaml`, `caddyfile`, `health.yaml`, and `CONTEXT.md`, modeled directly on `aspects/server/aspects/actualbudget/{mise.toml,compose.yaml,caddyfile,health.yaml}` and `aspects/server/aspects/health/caddyfile`:
   - `aspects/server/aspects/nogon/mise.toml`: declare `NOGON_VERSION = "v0.22.0"` in `[vars]`; manage `/etc/caddy/conf.d/nogon.caddy` (`template = true`), `/root/.config/health/config/nogon.yaml` (`source = "health.yaml"`, `template = true`), `/root/.config/nogon/compose/compose.yaml`, `/root/.config/nogon/compose` (`0755`), `/root/.local/share/nogon` (`group = "homelab"`, `mode = "2770"`), `/root/.config/nogon/compose.env` (`template = true`, `group = "homelab"`, `mode = "0640"`, templating `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `HOMELAB_GID`, and `NOGON_VERSION`), and `[bootstrap.compose.nogon]` (`project_dir = "/root/.config/nogon/compose"`, `files = ["compose.yaml"]`, `env_files = ["/root/.config/nogon/compose.env"]`, `project_name = "nogon"`, `state = "running"`, `remove_orphans = true`, `depends_on = ["service:docker"]`).
   - `aspects/server/aspects/nogon/compose.yaml`: run `ghcr.io/asciimoo/nogon:${NOGON_VERSION:?}` as `container_name: nogon` with `working_dir: /nogon/data`, `group_add: ["${HOMELAB_GID:?}"]`, `ports: ["127.0.0.1:4433:4433"]`, `volumes: ["${XDG_DATA_HOME}/nogon:/nogon/data"]`, `restart: unless-stopped`, and environment variables `NOGON_DATA_DIR: /nogon/data` (overrides the image's legacy `HISTER_DATA_DIR=/hister/data` default), `NOGON__SERVER__ADDRESS: 0.0.0.0:4433` (the container image already compiles `DefaultServerAddress=0.0.0.0:4433`; keeping it explicit matches upstream Docker docs and locks the web Settings listen-address control), and `NOGON__SERVER__BASE_URL: https://nogon.homelab.xyz` (required because the image defaults to `http://localhost:4433`, and Nogon validates CSRF/MCP origins and builds links against `server.base_url`).
   - `aspects/server/aspects/nogon/caddyfile`: route `nogon.{{ vars.DNS_DOMAIN }}` bound to `{{ vars.DNS_SERVER_IP }}` with `tls internal` and `reverse_proxy 127.0.0.1:4433`.
   - `aspects/server/aspects/nogon/health.yaml`: define Gatus endpoint `nogon` (`group: homelab`, `url: "https://nogon.{{ vars.DNS_DOMAIN }}/health"`, `interval: 60s`, condition `"[STATUS] == 200"`). Using Nogon's unauthenticated `/health` endpoint stays valid even if authentication is enabled later.
2. **Bootstrap loads the `nogon` aspect automatically on `converge`.** Create relative symlink `aspects/server/.mise/conf.d/nogon` pointing to `../../aspects/nogon`, matching the existing symlinks in `aspects/server/.mise/conf.d/`.
3. **Private DNS resolves `nogon.homelab.xyz` to `DNS_SERVER_IP`.** Add `{{ vars.DNS_SERVER_IP }} nogon.{{ vars.DNS_DOMAIN }}` to the `hosts` block in `aspects/server/aspects/dns/Corefile`. CoreDNS reloads the file automatically on converge.
4. **Gatus picks up the `nogon` probe with no changes to `aspects/server/mise.toml`.** Gatus polls `/config` every 30 seconds and reloads automatically when `/root/.config/health/config/nogon.yaml` is written; `mise run health` queries `https://health.homelab.xyz/api/v1/endpoints/statuses` and automatically includes `nogon`.

## Out of scope

- **Client-side browser extensions, CLI setup, and MCP client configuration** (Firefox/Chromium extensions, local `nogon` binary, editor MCP configs) — those belong to desktop/dotfiles aspects, not the homelab host deploy.
- **Optional Nogon integrations** (semantic search embeddings endpoint, browser crawlers such as `chromedp`/Firefox BiDi, OAuth/OIDC, or multi-user accounts) — not needed for a single-user private tailnet instance and can be enabled later via the web UI (`/nogon/data/config.web.yml`), `/nogon/data/config.yml`, or extra env vars (`yt-dlp` is already bundled in the official image).
- **Automated off-host backups of `$XDG_DATA_HOME/nogon`** — handled separately by backup workflows once the dataset exists.
- **Public internet exposure or Cloudflare DNS** — homelab apps are tailnet-only by design.

## Tests to add or update

`aspects/server` has no unit test suite; continuous verification runs through Gatus (`aspects/server/aspects/health/`) and `[tasks.health]` in `aspects/server/mise.toml`, plus live converge checks:

- Add Gatus drop-in `aspects/server/aspects/nogon/health.yaml` deployed to `/root/.config/health/config/nogon.yaml` (`https://nogon.{{ vars.DNS_DOMAIN }}/health`, `interval: 60s`, `[STATUS] == 200`). No edits to `[tasks.health]` in `aspects/server/mise.toml` are required.
- Live verification after `cd aspects/server && mise run converge` (`[bootstrap.hooks.post-tools]` in `aspects/server/mise.toml` runs after `[bootstrap.files]` and reloads Caddy automatically; run `ssh root@homelab systemctl reload caddy` only as a fallback if reload failed):
  - Wait up to ~30 seconds for Gatus to reload `/root/.config/health/config/nogon.yaml` and run its first probe, then run `mise run health` and confirm `ok  nogon` (with all other endpoints passing and exit `0`).
  - Run `getent hosts nogon.homelab.xyz` on the laptop and confirm it returns `DNS_SERVER_IP`.
  - Confirm `ssh root@homelab 'curl -fsS -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4433/health'` returns `200`, `https://nogon.homelab.xyz/` serves the Nogon web UI from the laptop, and `nogon` is green on `https://health.homelab.xyz`.
  - Run `ssh root@homelab 'docker exec nogon nogon --server-url http://127.0.0.1:4433 doctor'` (`--server-url` avoids hitting `https://nogon.homelab.xyz` from inside the container where Caddy's internal CA is untrusted), inspect `docker logs nogon --tail 50` and `docker logs health --tail 50`, and confirm `/root/.local/share/nogon` contains `.secret_key` and `db.sqlite3` with no permission errors.
  - Run a second `mise run converge` to confirm idempotency and data persistence across converges.

## Docs to add or update

- Add `aspects/server/aspects/nogon/CONTEXT.md` documenting host data path (`$XDG_DATA_HOME/nogon`), URL (`https://nogon.homelab.xyz/`), loopback port (`127.0.0.1:4433`), Gatus probe drop-in (`health.yaml` → `/root/.config/health/config/nogon.yaml`), version-bump workflow (`NOGON_VERSION` + `mise run converge`), and `homelab` group permission model (matching `aspects/server/aspects/actualbudget/CONTEXT.md`).
- Update `aspects/server/CONTEXT.md` to register `nogon` in the Aspects table, summary paragraph, and Routing table (the `health` task row now describes the generic Gatus API query and does not list individual aspects).
- Update `aspects/server/aspects/dns/CONTEXT.md` to include `nogon.homelab.xyz` in the record list and `getent hosts` verification commands, and update the stale `"The last three commands"` wording at line 54.

## Skills to use

- `code` — when turning this plan into the aspect files, symlink, Corefile entry, and Gatus probe drop-in.
- `documentation` — when writing `nogon/CONTEXT.md` and updating the server/DNS `CONTEXT.md` files (one source of truth, no hard-wrapped Markdown).
- `commit` — when creating the Living Systems Commit (`create(server): ...`) after verification.

## Acceptance criteria

- `aspects/server/aspects/nogon/{mise.toml,compose.yaml,caddyfile,health.yaml,CONTEXT.md}` and symlink `aspects/server/.mise/conf.d/nogon -> ../../aspects/nogon` exist on top of `master` (`df340dd1`), with `NOGON_VERSION = "v0.22.0"` pinned.
- `cd aspects/server && mise run converge` deploys the Caddy site, `/root/.config/health/config/nogon.yaml`, compose files, `compose.env`, and `/root/.local/share/nogon` (`root:homelab`, `2770`) and starts the `nogon` container cleanly without permission errors.
- `getent hosts nogon.homelab.xyz` resolves to `DNS_SERVER_IP`, `http://127.0.0.1:4433/health` returns `200` on the Pi, and `https://nogon.homelab.xyz/health` (and the web UI at `/`) serve Nogon over TLS from the laptop without exposing port `4433` on non-loopback interfaces.
- `cd aspects/server && mise run health` passes with `ok  nogon` reported by Gatus via `https://health.homelab.xyz/api/v1/endpoints/statuses` (with no changes to `aspects/server/mise.toml`).
- A second `mise run converge` is idempotent and preserves existing data in `/root/.local/share/nogon`.
