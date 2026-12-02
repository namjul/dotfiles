# Replace server health task with Gatus (`health` aspect)

- **Status:** proposed
- **Scope:** `aspects/server` — self-hosted Gatus aspect (`health`) at `https://health.homelab.xyz` plus thin CLI check in `[tasks.health]`
- **Related:** `aspects/server/mise.toml`, `aspects/server/CONTEXT.md`, `aspects/server/aspects/dns/Corefile`

## Goal

Replace the manual 135-line bash smoke test in `aspects/server/mise.toml` (`[tasks.health]`) with continuous declarative health probing via Gatus deployed through `mise run converge`, and shrink `mise run health` to a thin laptop-side query against the Gatus status API.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Tool | Gatus (`ghcr.io/twin/gatus`) | Active HTTP/HTTPS/DNS prober, tiny `arm64` Go image (`FROM scratch`), YAML config-as-code matching `mise bootstrap`. Healthchecks.io is push/cron-oriented and does not actively probe HTTP endpoints; Beszel focuses on host/Docker/systemd telemetry without active HTTP/DNS endpoint probes. |
| Aspect name & URL | Aspect `health`, hostname `health.homelab.xyz` | Matches capability naming (`dns`, `proxy`), aligns XDG paths and `mise run health`, and decouples URLs/paths from the underlying binary. |
| Config ownership | Per-aspect drop-ins in `$XDG_CONFIG_HOME/health/config/<aspect>.yaml` + `00-base.yaml` in `health` | Mirrors `/etc/caddy/conf.d/*.caddy`. Gatus merges and hot-reloads all `*.yaml` files in `GATUS_CONFIG_PATH`, keeping each aspect's probes next to its `caddyfile`. |
| Probe scope | Edge HTTPS (`https://<service>.homelab.xyz/`) + CoreDNS DNS lookup | One check per service validates CoreDNS, Caddy, internal TLS, and the backend together without `network_mode: host` or duplicate localhost cards. |
| Persistence | SQLite at `$XDG_DATA_HOME/health/data.db` | Preserves uptime history across restarts/reboots and matches `$XDG_DATA_HOME/<aspect>` (`group = "homelab"`, `mode = "2770"`). |
| Alerting | None initially (dashboard + CLI only) | Keeps the aspect secret-free; a provider and `default-alert` block can be added to `00-base.yaml` later without touching per-aspect files. |
| CLI task (`[tasks.health]`) | Query `https://health.homelab.xyz/api/v1/endpoints/statuses` from laptop | Zero hardcoded service list; also proves laptop → Tailscale → CoreDNS → Caddy TLS → Gatus after `mise run converge`. |

## Host layout

| Role | Git source | On Pi | Mode / Owner |
|---|---|---|---|
| Caddy site | `aspects/server/aspects/health/caddyfile` | `/etc/caddy/conf.d/health.caddy` | default |
| Base Gatus config | `aspects/server/aspects/health/config.yaml` | `/root/.config/health/config/00-base.yaml` | `0644` |
| Per-aspect probes | `aspects/server/aspects/<name>/health.yaml` | `/root/.config/health/config/<name>.yaml` | `0644` |
| Compose project | `aspects/server/aspects/health/compose.yaml` | `/root/.config/health/compose/compose.yaml` | default |
| Compose env | templated in `aspects/server/aspects/health/mise.toml` | `/root/.config/health/compose.env` | `0640`, group `homelab` |
| SQLite storage | directory only | `/root/.local/share/health` (`/data/data.db`) | `2770`, group `homelab` |
| Localhost listener | Gatus container port `8080` | `127.0.0.1:8085` | bridge port publish |

## Implementation steps

### 1. Add the `health` aspect

Create `aspects/server/aspects/health/` and wire it via symlink `aspects/server/.mise/conf.d/health -> ../../aspects/health`.

- **`mise.toml`**:
  - Pin `GATUS_VERSION` in `[vars]` (check latest `v5.x` tag, e.g., `v5.38.0`).
  - Declare `/etc/caddy/conf.d/health.caddy` (`template = true`), `/root/.config/health/config/00-base.yaml`, `/root/.config/health/compose/compose.yaml`, and templated `/root/.config/health/compose.env` (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `HOMELAB_GID`, `DNS_SERVER_IP`, `GATUS_VERSION`).
  - Declare directories `/root/.config/health/compose` (`0755`), `/root/.config/health/config` (`0755`), and `/root/.local/share/health` (`group = "homelab"`, `mode = "2770"`).
  - Declare `[bootstrap.compose.health]` with `depends_on = ["service:docker", "service:caddy"]` so Caddy's internal PKI exists before Gatus mounts `root.crt`.
- **`compose.yaml`**:
  - Image `ghcr.io/twin/gatus:${GATUS_VERSION:?}`, `container_name: health`, `restart: unless-stopped`.
  - Publish `127.0.0.1:8085:8080` (avoids colliding with Anki on `8080`), add `group_add: ["${HOMELAB_GID:?}"]`.
  - Set `dns: ["${DNS_SERVER_IP:?}"]` so container lookups for `*.homelab.xyz` go through CoreDNS.
  - Set `environment`: `GATUS_CONFIG_PATH=/config` and `SSL_CERT_DIR=/etc/ssl/certs:/etc/ssl/caddy` so Go's `crypto/x509` trusts both the built-in public CA bundle and Caddy's internal root CA.
  - Mount `${XDG_CONFIG_HOME}/health/config:/config:ro`, `${XDG_DATA_HOME}/health:/data`, and `${XDG_DATA_HOME}/caddy/pki/authorities/local/root.crt:/etc/ssl/caddy/root.crt:ro`. Never mount the parent `local/` directory, which contains Caddy's private CA keys (`root.key`, `intermediate.key`).
- **`config.yaml`** (deployed as `00-base.yaml`):
  - Configure `web.port: 8080`, `storage: { type: sqlite, path: /data/data.db }`, and `ui` title/header.
- **`caddyfile`**:
  - Serve `health.homelab.xyz` bound to `{{ vars.DNS_SERVER_IP }}` with `tls internal` and `reverse_proxy 127.0.0.1:8085`.
- **`CONTEXT.md`**:
  - Document the aspect, paths, drop-in convention, and the manual cleanup note when retiring an aspect.

### 2. Add DNS record

In `aspects/server/aspects/dns/Corefile`, add `{{ vars.DNS_SERVER_IP }} health.{{ vars.DNS_DOMAIN }}` to the `hosts` block.

### 3. Add per-aspect drop-in probes

In each sibling aspect's `mise.toml`, add `[bootstrap.files."/root/.config/health/config/<aspect>.yaml"]` with `source = "health.yaml"` and `template = true`, and create `health.yaml`:

- **`anki`**: `https://anki.{{ vars.DNS_DOMAIN }}/` (`interval: 60s`, `[CONNECTED] == true`, `[STATUS] < 500` — Anki sync server does not return 200 on `GET /`).
- **`actualbudget`**: `https://budget.{{ vars.DNS_DOMAIN }}/` (`interval: 60s`, `[STATUS] == 200`).
- **`syncthing`**: `https://sync.{{ vars.DNS_DOMAIN }}/` (`interval: 60s`, `[STATUS] == 401` — `GUI_AUTH` is enabled; verify exact status on first converge).
- **`proxy`**: `https://proxy.{{ vars.DNS_DOMAIN }}/` (`interval: 60s`, `[STATUS] == 400`).
- **`dns`**: DNS probe targeting `{{ vars.DNS_SERVER_IP }}` with `dns: { query-name: "anki.{{ vars.DNS_DOMAIN }}", query-type: "A" }`, `interval: 60s`, `[DNS_RCODE] == NOERROR`, `[BODY] == {{ vars.DNS_SERVER_IP }}`.

### 4. Replace `[tasks.health]` in `aspects/server/mise.toml`

Replace the bash body of `[tasks.health]` with a laptop-side check that fetches `https://health.homelab.xyz/api/v1/endpoints/statuses` via `curl -skf --connect-timeout 5` and parses the JSON array with `jq`:

- Fail if the request fails or returns zero endpoints.
- For each endpoint, inspect `.results[-1]` (latest check): print `ok` when `.success == true`, print `FAIL` when `.success != true` or `.results` is empty (pending right after container start), and exit non-zero on any failure.

### 5. Update docs

- Update `aspects/server/CONTEXT.md` (aspects table, routing table, service summary, `health` task description).
- Update `aspects/server/aspects/dns/CONTEXT.md` (add `health.homelab.xyz` to the DNS record list and verify commands).

## Edge cases and caveats

- **Single-host visibility:** Gatus runs on the Pi, so it will not alert if the entire Pi goes offline. Adding an external dead-man's-switch (e.g., hosted `healthchecks.io`) or push alerts remains a standalone follow-up in `00-base.yaml`.
- **Stale drop-in files:** `mise bootstrap` writes declared files but does not prune removed ones. Retiring an aspect requires deleting its old `/root/.config/health/config/<aspect>.yaml` file on the Pi (same as `/etc/caddy/conf.d/*.caddy`).
- **Docker bridge to Tailscale IP:** Existing UFW rules in `aspects/server/mise.toml` allow TCP 443 and TCP/UDP 53. Verify during converge that the bridge-networked `health` container reaches `DNS_SERVER_IP:53` and `DNS_SERVER_IP:443` cleanly.

## Verification

1. Run `mise run converge` from `aspects/server`.
2. Inspect `ssh root@homelab 'docker logs health --tail 50'` to confirm all 5 drop-in files loaded, SQLite opened `/data/data.db`, and no DNS or TLS `x509` errors occurred.
3. Run `mise run health` from the laptop and verify all 5 endpoints report `ok` and exit `0`.
4. Open `https://health.homelab.xyz` from the laptop and confirm all 5 endpoints are green in the dashboard.
