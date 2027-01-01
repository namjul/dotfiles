# server

Manages the homelab host (`SERVER`, default `homelab`). Active homelab aspects live in `aspects/server/aspects/<name>/` and activate via symlinks in `aspects/server/.mise/conf.d/<name>`. Legacy VPS definitions in `aspects/server/archive/` never bootstrap; copy into `aspects/` when promoting to the Pi.

Deploy is bootstrap-only from the laptop via `mise run converge` (`mise bootstrap remote homelab --remote-env homelab`). Laptop SSH ops live in `aspects/server/mise.toml` and executable scripts under `aspects/server/.mise/tasks/<aspect>/` (run `mise tasks` for the full list).

## Principles

**Idempotent.** Converging twice leaves the same system as converging once. Every declaration states a desired end condition, not an action to perform, so re-running rewrites the same bytes, restarts only what actually changed, and never accumulates a second copy of anything. A converge that finds nothing to change must change nothing. Work that cannot be expressed as desired state -- generating a key pair, initializing a restic repository, joining the tailnet -- is a separately named task, never a step inside `converge`.

**Declarative coverage.** Every property that matters to how the host runs is either declared in this repo or deliberately left unowned, with no third category. Idempotency only extends as far as the declarations reach, so state an application writes for itself -- its database, its admin settings, its generated config -- must either be corrected by a converge step, or have the setting that names the host removed, so no value outside the repo can disagree with it. The failure mode to avoid is a hand-set value in application state that converge neither writes nor verifies: a rename, a rebuild, or a settings save then diverges silently, and the next person finds it by debugging. When an application insists on recording a hostname, the honest choices are to reconcile it on every converge or to leave it unset, never to set it once by hand and hope.

## Lifecycle

- **Day 0 (prepare):** Hardware, OS image flashing, and cloud-init (`config/user-data.yaml`).
- **Day 1 (provision):** `mise run local:prepare`, `mise run converge`, `mise run tailscale:join` (plus per-aspect one-time setup in each aspect's `CONTEXT.md`).
- **Day 2 (operate):** `mise run converge` (config/app deploys), `mise run os:upgrade` + `mise run reboot-if-required` (OS updates), `mise run health` (Gatus status), `mise run aspect:logs <aspect>`.
- **Tailnet Lock:** Enabled on the tailnet. New devices must have their node key signed from a trusted signing device (`tailscale lock sign nodekey:<key>`). The homelab's one-time auth key must be pre-signed (`tailscale lock sign <auth-key>`) before `mise run tailscale:join`, or its node key signed after it appears locked out. Android devices can be signed but cannot act as signing devices.

## Host conventions

- **XDG base directories:** `/etc/environment` sets all four `XDG_*` variables together (from `aspects/server/mise.toml` `[vars]`, rendered on converge) using literal `/root/...` paths because `/etc/environment` is not shell-expanded. Daemon config stays under `/etc` (e.g. Caddy); aspect state uses `$XDG_CONFIG_HOME/<aspect>/...`, `$XDG_DATA_HOME/<aspect>/...`, and `$XDG_CACHE_HOME/<aspect>/...` (no `/srv/square`, `/etc/homelab`, or `/opt/homelab`). Do not set a lone `XDG_*` or mix with per-tool paths (`MISE_DATA_DIR`, `GOCACHE`, ...). Systemd units that must match login use `EnvironmentFile=-/etc/environment`, not a single-variable override.
- **Shared `homelab` group:** Declared in `[bootstrap.groups]` (before files) for shared container/host RW on data directories; `root` is added via `post-packages` (`usermod`, not `[bootstrap.users]` -- mise blocks managing `root`).
- **Timezone & memory cgroups:** Asserted by `[tasks.bootstrap]` at the end of every converge (`Europe/Vienna` instead of Raspberry Pi OS's `Europe/London`, and `cgroup_memory=1 cgroup_enable=memory` in `/boot/firmware/cmdline.txt`, writing `/var/run/reboot-required` until rebooted).
- **Mise-managed runtimes:** Invoke language runtimes and mise-managed tools (`python`, `deno`, `node`, `restic`, etc.) via `/root/.local/bin/mise exec <tool> -- ...` rather than OS-packaged binaries (`python3`, `node`), so systemd units, aspect scripts, and remote SSH tasks use pinned mise versions instead of drifting with Debian's defaults. System utilities (`bash`, `curl`, `jq`, `flock`, `rsync`, `systemctl`, `docker`, etc.) remain OS-native.
- **Remote-only tools:** Put homelab-only `[tools]` in an aspect's `mise.homelab.toml` so `--remote-env homelab` installs them only on the Pi. Because `bootstrap remote` runs from a temporary staging directory, opt into interactive SSH activation by deploying `mise.homelab.toml` to `$XDG_CONFIG_HOME/mise/conf.d/<aspect>.toml` (`bootstrap/root/.bashrc` runs `eval "$(mise activate bash)"`).

## Webapp conventions

- **Zero-build source deploy (`Deno.bundle`):** Ship `server.ts`/`web.ts`, `client.tsx`, `deno.json`, and `deno.lock` directly to `$XDG_CONFIG_HOME/<aspect>/`. Serve a minimal HTML shell with `#initial-state` JSON (escaping `<` as `\u003c`), vendored `@tailwindcss/browser` at `/tailwind.js`, and `client.tsx` bundled once in memory at `/client.js` (clearing cache on failure). Pre-cache server and client entrypoints in `ExecStartPre` so runtime stays locked to minimal `--allow-net` and `--allow-write`.
- **Explicit state machines (XState v6):** Model all lifecycle, mode, timer, async, and multi-step chord state explicitly in XState v6 machines (`setup`, `schemas`, transition functions with `enq`) so invalid states are unrepresentable and every transition is inspectable and testable. Never introduce implicit boolean or nullable state machines scattered across handlers and `useEffect`.
- **Ark UI for every stateful control, system theme only:** Use `@ark-ui/react` primitives for anything with state, selection, disclosure, scrolling, pagination, dialogs, or toasts rather than hand-rolling controls. Rely on Tailwind v4 `dark:` (`prefers-color-scheme`) with zero custom CSS files.
- **Desktop keyboard ergonomics, mobile touch viewing:** Optimize desktop for Vim-first operation (`j`/`k`, `gg`/`G`, `Ctrl-d`/`Ctrl-u`, `H`/`L`, `/`, `?`, capture-phase key handling guarding editable inputs and `AltGr`) and mobile for single-column touch reading and action (`min-h-10` targets, sticky back + primary action).
- **Delightful defaults:** Prefer playful, ready-to-use defaults over blank or generic placeholders.
- **Pure client logic + deep server seam, tested in Deno (no DOM):** Put persistence and domain logic behind a narrow `@evolu/common` `Result` seam on the server, and pure state/machine/projection helpers at the top of `client.tsx` sharing types via `import type`. One `deno test` run verifies storage, HTTP routes, state machines, and live `Deno.bundle` without a browser.
- **Fail-closed boundaries & verified SQLite indexes:** Private apps authenticate via `@hono/oidc-auth` (explicit `/callback` + `OIDC_AUTH_EXTERNAL_URL` for Caddy TLS, host-local `0600` secrets, `503` when unconfigured). Untrusted HTML renders inside `<iframe sandbox="">` with `default-src 'none'`. SQLite uses WAL + covering/partial indexes verified with `EXPLAIN QUERY PLAN` so UI queries never scan inline body columns.

## Aspects

| Aspect | Role | Read |
|--------|------|------|
| `caddy` | HTTPS edge (`/etc/caddy/`, internal CA) | `aspects/caddy/CONTEXT.md` |
| `anki` | Anki sync server | `aspects/anki/CONTEXT.md` |
| `actualbudget` | Actual Budget | `aspects/actualbudget/CONTEXT.md` |
| `syncthing` | Tailnet-only Syncthing hub | `aspects/syncthing/CONTEXT.md` |
| `dns` | CoreDNS private resolver | `aspects/dns/CONTEXT.md` |
| `health` | Gatus uptime probes | `aspects/health/CONTEXT.md` |
| `nogon` | Private search (Nogon) | `aspects/nogon/CONTEXT.md` |
| `silverbullet` | Notes / PKM (SilverBullet) | `aspects/silverbullet/CONTEXT.md` |
| `beszel` | Host and Docker metrics | `aspects/beszel/CONTEXT.md` |
| `paseo` | Coding agent daemon and web UI | `aspects/paseo/CONTEXT.md` |
| `backup` | Daily encrypted restic backups to Synology | `aspects/backup/CONTEXT.md` |
| `smarthome` | Zigbee2MQTT, Mosquitto MQTT, studio light page | `aspects/smarthome/CONTEXT.md` |
| `opencloud` | Personal file sync and sharing | `aspects/opencloud/CONTEXT.md` |
| `pocketid` | OpenID Connect provider | `aspects/pocketid/CONTEXT.md` |
| `mail` | Append-only Gmail backup, SQLite index, auto-classification, and read-only web UI (`mail.homelab.xyz`) | `aspects/mail/CONTEXT.md` |
| `notify` | Shared Telegram Bot API sender and named chat/topic routing | `aspects/notify/CONTEXT.md` |
| `renovate` | Daily local Renovate dependency dashboard | `aspects/renovate/CONTEXT.md` |
| `rss` | Declarative RSS/Atom reader (`rss.homelab.xyz`) and `notify` digest snapshot API | `aspects/rss/CONTEXT.md` |
| `ollama` | Local CPU-capped Ollama inference service | `aspects/ollama/CONTEXT.md` |
| `index` | Aspect index (Glance) at `https://homelab.xyz` | `aspects/index/CONTEXT.md` |
| `git` | Bare Git host over tailnet SSH (`git.homelab.xyz`) | `aspects/git/CONTEXT.md` |
| `website` | Static sites / SSG builds (archived) | `archive/website/CONTEXT.md` |

Design history: `docs/plans/archive/2026-09-23-server-homelab-bootstrap-layout.md`. Offline recovery: `docs/homelab-recovery.md`.
