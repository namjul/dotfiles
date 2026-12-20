# server

Manages the homelab host (`SERVER`, default `homelab`). **Active** homelab aspects live in `aspects/server/aspects/<name>/` (same git-unit pattern as repo-root aspects). **Legacy / VPS** definitions are in `aspects/server/archive/` — never bootstrap; copy into `aspects/` when promoting to the Pi.

Deploy is **bootstrap-only** from the laptop: `mise run converge` → `mise bootstrap remote homelab`. **Daemon config** stays under `/etc` (e.g. Caddy). **Root tool and aspect state** use the **XDG quartet** from `/etc/environment` (`[vars]` in `mise.toml` → templated on converge). Compose aspects declare paths as `$XDG_CONFIG_HOME/<aspect>/…` and `$XDG_DATA_HOME/<aspect>/…` — no `/srv/square`, `/etc/homelab`, or `/opt/homelab`.

## Principles

**Idempotent.** Converging twice leaves the same system as converging once. Every declaration states a desired end condition, not an action to perform, so re-running rewrites the same bytes, restarts only what actually changed, and never accumulates a second copy of anything. A converge that finds nothing to change must change nothing. Work that cannot be expressed as desired state — generating a key pair, initializing a restic repository, joining the tailnet — is a separately named task, never a step inside `converge`.

**Declarative coverage.** Every property that matters to how the host runs is either declared in this repo or deliberately left unowned, with no third category. Idempotency only extends as far as the declarations reach, so state an application writes for itself — its database, its admin settings, its generated config — must either be corrected by a converge step, or have the setting that names the host removed, so no value outside the repo can disagree with it. The failure mode to avoid is a hand-set value in application state that converge neither writes nor verifies: a rename, a rebuild, or a settings save then diverges silently, and the next person finds it by debugging. When an application insists on recording a hostname, the honest choices are to reconcile it on every converge or to leave it unset, never to set it once by hand and hope.

## Aspects (homelab)

| Aspect | Role | CONTEXT |
|--------|------|---------|
| **caddy** | HTTPS edge — config via bootstrap to `/etc/caddy/` | `aspects/caddy/CONTEXT.md` |
| **anki** | Anki sync server — Docker via `[bootstrap.compose.anki]` in `aspects/anki/mise.toml` (`.mise/conf.d/anki`) | `aspects/anki/CONTEXT.md` |
| **actualbudget** | Actual Budget — Docker via `[bootstrap.compose.actualbudget]` in `aspects/actualbudget/mise.toml` (`.mise/conf.d/actualbudget`) | `aspects/actualbudget/CONTEXT.md` |
| **syncthing** | Tailnet-only Syncthing hub — Docker via `[bootstrap.compose.syncthing]` in `aspects/syncthing/mise.toml` (`.mise/conf.d/syncthing`) | `aspects/syncthing/CONTEXT.md` |
| **dns** | CoreDNS private resolver — Docker via `[bootstrap.compose.coredns]` in `aspects/dns/mise.toml` (`.mise/conf.d/dns`) | `aspects/dns/CONTEXT.md` |
| **proxy** | CORS proxy for tailnet browser consumers — systemd unit `proxy.service` via `[bootstrap.files]` in `aspects/proxy/mise.toml` (`.mise/conf.d/proxy`) | `aspects/proxy/CONTEXT.md` |
| **health** | Gatus uptime probes — Docker via `[bootstrap.compose.health]` in `aspects/health/mise.toml` (`.mise/conf.d/health`) | `aspects/health/CONTEXT.md` |
| **nogon** | Private search (Nogon) — Docker via `[bootstrap.compose.nogon]` in `aspects/nogon/mise.toml` (`.mise/conf.d/nogon`) | `aspects/nogon/CONTEXT.md` |
| **silverbullet** | Notes / PKM (SilverBullet) — Docker via `[bootstrap.compose.silverbullet]` in `aspects/silverbullet/mise.toml` (`.mise/conf.d/silverbullet`) | `aspects/silverbullet/CONTEXT.md` |
| **beszel** | Host and Docker metrics / disk usage (Beszel) — Docker via `[bootstrap.compose.beszel]` in `aspects/beszel/mise.toml` (`.mise/conf.d/beszel`) | `aspects/beszel/CONTEXT.md` |
| **paseo** | Coding agent daemon and web UI with `pi` and `agy` (Paseo) — Docker via `[bootstrap.compose.paseo]` in `aspects/paseo/mise.toml` (`.mise/conf.d/paseo`) | `aspects/paseo/CONTEXT.md` |
| **backup** | Daily encrypted restic backups to Synology over LAN SFTP — systemd timer `backup.timer` via `[bootstrap.services."backup.timer"]` in `aspects/backup/mise.toml` (`.mise/conf.d/backup`) | `aspects/backup/CONTEXT.md` |
| **smarthome** | Zigbee2MQTT + Mosquitto MQTT broker — Docker via `[bootstrap.compose.smarthome]` in `aspects/smarthome/mise.toml` (`.mise/conf.d/smarthome`); studio light page as `smarthome-web.service` | `aspects/smarthome/CONTEXT.md` |
| **opencloud** | Personal file sync and sharing (OpenCloud) — Docker via `[bootstrap.compose.opencloud]` in `aspects/opencloud/mise.toml` (`.mise/conf.d/opencloud`) | `aspects/opencloud/CONTEXT.md` |
| **pocketid** | OpenID Connect provider (Pocket ID) — Docker via `[bootstrap.compose.pocketid]` in `aspects/pocketid/mise.toml` (`.mise/conf.d/pocketid`) | `aspects/pocketid/CONTEXT.md` |
| **mail** | Hourly append-only Gmail Maildir backup (`sync.py`) — systemd timer `mail.timer` via `[bootstrap.services."mail.timer"]` in `aspects/mail/mise.toml` (`.mise/conf.d/mail`) | `aspects/mail/CONTEXT.md` |
| **renovate** | Daily read-only dependency check — systemd timer `renovate.timer` running Renovate in local mode and publishing a static report at `renovate.homelab.xyz` (`.mise/conf.d/renovate`) | `aspects/renovate/CONTEXT.md` |
| **ollama** | Local CPU-capped Ollama inference service (`ollama/ollama`) — Docker via `[bootstrap.compose.ollama]` in `aspects/ollama/mise.toml` (`.mise/conf.d/ollama`) | `aspects/ollama/CONTEXT.md` |

**Caddy:** binary and unit from bootstrap; unit loads `EnvironmentFile=-/etc/environment`; PKI at `$XDG_DATA_HOME/caddy/…`. **Anki:** compose at `$XDG_CONFIG_HOME/anki/compose`, env at `$XDG_CONFIG_HOME/anki/compose.env`, sync data at `$XDG_DATA_HOME/anki/sync`, served at `anki.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **Actual Budget:** compose at `$XDG_CONFIG_HOME/actualbudget/compose`, env at `$XDG_CONFIG_HOME/actualbudget/compose.env`, data at `$XDG_DATA_HOME/actualbudget`, served at `budget.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **CoreDNS:** compose at `$XDG_CONFIG_HOME/coredns/compose`, Corefile and private records at `$XDG_CONFIG_HOME/coredns/`. **Proxy:** Node script at `$XDG_CONFIG_HOME/proxy/server.mjs`, systemd unit `proxy.service`, served at `proxy.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **Nogon:** compose at `$XDG_CONFIG_HOME/nogon/compose`, config at `$XDG_CONFIG_HOME/nogon/config.yml`, env at `$XDG_CONFIG_HOME/nogon/compose.env`, index data at `$XDG_DATA_HOME/nogon`, served at `nogon.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **SilverBullet:** compose at `$XDG_CONFIG_HOME/silverbullet/compose`, env at `$XDG_CONFIG_HOME/silverbullet/compose.env`, data at `$XDG_DATA_HOME/silverbullet`, served at `silverbullet.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **Beszel:** compose at `$XDG_CONFIG_HOME/beszel/compose`, env at `$XDG_CONFIG_HOME/beszel/compose.env`, data and socket under `$XDG_DATA_HOME/beszel`, served at `beszel.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **Paseo:** compose at `$XDG_CONFIG_HOME/paseo/compose`, env and host-local `secrets.env` under `$XDG_CONFIG_HOME/paseo`, state and projects under `$XDG_DATA_HOME/paseo`, served at `paseo.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **Backup:** `restic` installed via `mise.homelab.toml`, config/scripts and host-local credentials under `$XDG_CONFIG_HOME/backup`, daily systemd timer `backup.timer` backing up `$XDG_DATA_HOME` and `$XDG_CONFIG_HOME` to Synology over SFTP and pushing a Gatus heartbeat. **Smarthome:** Zigbee2MQTT + Mosquitto compose at `$XDG_CONFIG_HOME/smarthome/compose`, Mosquitto config at `$XDG_CONFIG_HOME/smarthome/mosquitto/mosquitto.conf`, data under `$XDG_DATA_HOME/smarthome/{zigbee2mqtt,mosquitto/data}`, Zigbee2MQTT UI served at `zigbee.homelab.xyz` (Caddy site bound to `DNS_SERVER_IP`), Mosquitto listening on `127.0.0.1:1883` and `${DNS_SERVER_IP}:1883`. **OpenCloud:** compose at `$XDG_CONFIG_HOME/opencloud/compose`, env and optional host-local `secrets.env` under `$XDG_CONFIG_HOME/opencloud`, config and data under `$XDG_DATA_HOME/opencloud`, served at `opencloud.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`. **Pocket ID:** compose at `$XDG_CONFIG_HOME/pocketid/compose`, `secrets/encryption_key` under `$XDG_CONFIG_HOME/pocketid`, SQLite/uploads under `$XDG_DATA_HOME/pocketid`, cache under `$XDG_CACHE_HOME/pocketid`, served at `auth.homelab.xyz` with the Caddy site bound to `DNS_SERVER_IP`; users, groups, and OIDC clients live in Pocket ID's SQLite database. **Mail:** stdlib Python 3 IMAP retriever (`sync.py`), wrapper script, and host-local App Password under `$XDG_CONFIG_HOME/mail`, append-only Maildir (`2750`, group `homelab`) and UID state (`gmail.json`) under `$XDG_DATA_HOME/mail/{maildir,state}`, hourly systemd timer `mail.timer` pushing a Gatus heartbeat (`homelab_mail`). **Renovate:** daily systemd timer `renovate.timer` runs `ghcr.io/renovatebot/renovate` in local mode (`dryRun: "lookup"`) against the server manifests synced into `$XDG_DATA_HOME/renovate/source` on converge, renders `$XDG_DATA_HOME/renovate/www/index.html` (served by Caddy at `renovate.homelab.xyz`), and pushes a Gatus heartbeat (`homelab_renovate`). Shared container↔host RW uses Unix group **`homelab`** on the data dirs.

**Tailscale:** `tailscaled` via bootstrap on **`converge`**; join from laptop **`tailscale:join`**. Laptop SSH ops live in **`aspects/server/mise.toml`**. Unix group **`homelab`** is declared in **`[bootstrap.groups]`** (before files); root is added via **`post-packages`** (`usermod`, not `[bootstrap.users]` — mise blocks managing `root`). **Syncthing:** the hub is published at `sync.homelab.xyz` through Caddy. The Caddy site and the sync listener bind the current `DNS_SERVER_IP`; the GUI process listens on `127.0.0.1:8384`, and the sync listener uses TCP and UDP port `22000`. Discovery, relays, NAT traversal, and the default folder are disabled by the Syncthing aspect; devices and folders remain in its mounted configuration across converges.

**Host timezone & memory cgroups:** set by the `bootstrap` task (mise runs it at the end of every converge). Raspberry Pi OS ships `Europe/London` (asserted to `Europe/Vienna`) and firmware defaults to `cgroup_disable=memory` (`cgroup_memory=1 cgroup_enable=memory` are ensured in `/boot/firmware/cmdline.txt` so Docker memory accounting and Beszel container stats work, writing `/var/run/reboot-required` until rebooted).

**Health:** Gatus at `health.homelab.xyz` with per-aspect probe drop-ins under `$XDG_CONFIG_HOME/health/config/`. SQLite history at `$XDG_DATA_HOME/health/data.db`. Local listener `127.0.0.1:8085`.

## Mise tasks

Set `SERVER` per host. Flash / first boot stays manual (`config/user-data.yaml`).

| Task | When |
|------|------|
| `local:prepare` | Laptop: sops SSH keys + ssh client snippet (once; before first SSH) |
| `converge` / `default` | Full `bootstrap remote homelab` — sole deploy entrypoint (no OS `full-upgrade`) |
| `os:upgrade` | SSH: `apt-get update`, `full-upgrade`, `autoremove`, and reboot notice |
| `reboot-if-required` | SSH: reboot if `/var/run/reboot-required` |
| `tailscale:join` | Laptop: one-time auth key → Pi `tailscale up` |
| `tailscale:status` | SSH: `tailscale status` + tailnet IPv4 |
| `caddy:root-ca` | `scp` internal CA from `$XDG_DATA_HOME/caddy/pki/…` on SERVER; `--trust` for local p11-kit |
| `health` | Laptop: query `https://health.homelab.xyz/api/v1/endpoints/statuses` (Tailscale DNS, TLS, Caddy, Gatus) |
| `backup:keygen` | Laptop: generate SSH key + restic password into sops-encrypted `secrets/backup.yml` (once) |
| `backup:push-secrets` | Laptop: decrypt `secrets/backup.yml` (sops) and install backup creds on SERVER |
| `backup:init` | SSH: verify Synology SFTP from SERVER and initialize the restic repository |
| `backup:run` | Laptop: trigger `backup.service` on SERVER and print recent journal output |
| `backup:snapshots` | Laptop: list restic snapshots stored on Synology |
| `pocketid:keygen` | Laptop: generate Pocket ID encryption key into sops-encrypted `secrets/pocketid.yml` (once) |
| `pocketid:push-secrets` | Laptop: decrypt `secrets/pocketid.yml` (sops) and install Pocket ID encryption key on SERVER |
| `mail:set-secret` | Laptop: prompt for Gmail App Password and write sops-encrypted `secrets/mail.yml` (once) |
| `mail:push-secrets` | Laptop: decrypt `secrets/mail.yml` (sops) and install Gmail App Password on SERVER |
| `mail:list-folders` | SSH: list Gmail IMAP folders using installed credentials to verify `All Mail` name |
| `mail:run` | Laptop: trigger `mail.service` on SERVER and print recent journal output |
| `mail:status` | SSH: show Maildir message count, disk usage, and latest sync logs on SERVER |
| `renovate:run` | Laptop: trigger `renovate.service` on SERVER, refresh `renovate.homelab.xyz`, and print recent journal output |

New host (Day 1): `mise run local:prepare`, `mise run converge`, `mise run tailscale:join`. Ongoing (Day 2): `mise run converge` for config/app deploys, `mise run os:upgrade` (+ `mise run reboot-if-required`) for OS updates.

## Glossary

- **Day 0:** Pre-launch preparation — hardware, OS image flashing, and cloud-init (`config/user-data.yaml`).
- **Day 1:** First-time provisioning of a new host — SSH keys (`local:prepare`), initial `converge`, and joining Tailscale (`tailscale:join`).
- **Day 2:** Ongoing operations after launch — config/aspect deploys (`converge`), OS package upgrades (`os:upgrade`, `reboot-if-required`), and monitoring (`health`).

### XDG base directories

`/etc/environment` sets **all four** `XDG_*` variables together (from `aspects/server/mise.toml` `[vars]`, rendered on converge). Values are root’s spec-default literals (`/root/.config`, `/root/.local/share`, …) — not `$HOME`-relative, because `/etc/environment` is not shell-expanded. Aspects and bootstrap paths that need declarations use **`$XDG_CONFIG_HOME` / `$XDG_DATA_HOME`** (or the same literals in bootstrap registry keys). Do **not** set a lone `XDG_*` or mix with per-tool paths (`MISE_DATA_DIR`, `GOCACHE`, …). Units that must match login (e.g. Caddy) use **`EnvironmentFile=-/etc/environment`**, not a single-variable override.

### Remote-only tools & interactive shell activation

Put homelab-only `[tools]` in an aspect's `mise.homelab.toml` so `mise bootstrap remote --remote-env homelab` installs them on the Pi without installing them on the laptop. Because `bootstrap remote` runs from a temporary staging directory, tools are not globally active in interactive SSH shells unless an aspect opts in by deploying its `mise.homelab.toml` to `$XDG_CONFIG_HOME/mise/conf.d/<aspect>.toml` (`bootstrap/root/.bashrc` runs `eval "$(mise activate bash)"`). Systemd units should still launch tools via `/root/.local/bin/mise exec <tools> -- ...` so they do not depend on interactive shell activation.

## Host convergence

| Layer | Where | Runs from | Delivers |
|-------|--------|-----------|----------|
| **Bootstrap remote** | `aspects/server/mise.toml` + `.mise/conf.d/` (e.g. `anki` → `aspects/anki/`) + `bootstrap/` | Laptop: `mise run converge` | OS packages, mise `[tools]`, Caddy unit + configs, Anki and Syncthing compose, sshd, UFW, `final-hook` |
| **Laptop SSH ops** | `[tasks.*]` in `aspects/server/mise.toml` and executable scripts under `.mise/tasks/<aspect>/` | Laptop | Remote shell over SSH |

**Pi migration (one-time):** move Anki data to `$XDG_DATA_HOME/anki/sync`; migrate Caddy PKI to `$XDG_DATA_HOME/caddy/pki` if needed; copy from `/var/lib/anki/sync` or square paths if present; remove stale trees when empty; replace group **`square`** with **`homelab`**.

## Routing

| Task | Aspect | Read |
|------|--------|------|
| Caddy HTTPS edge | `caddy` | `aspects/caddy/CONTEXT.md` |
| Anki sync server | `anki` | `aspects/anki/CONTEXT.md` |
| Actual Budget | `actualbudget` | `aspects/actualbudget/CONTEXT.md` |
| Syncthing hub | `syncthing` | `aspects/syncthing/CONTEXT.md` |
| Private DNS resolver | `dns` | `aspects/dns/CONTEXT.md` |
| Uptime / edge probes | `health` | `aspects/health/CONTEXT.md` |
| Nogon private search | `nogon` | `aspects/nogon/CONTEXT.md` |
| SilverBullet notes | `silverbullet` | `aspects/silverbullet/CONTEXT.md` |
| Beszel disk & host metrics | `beszel` | `aspects/beszel/CONTEXT.md` |
| Paseo coding agent daemon | `paseo` | `aspects/paseo/CONTEXT.md` |
| Daily Synology backups | `backup` | `aspects/backup/CONTEXT.md` |
| Smarthome (Zigbee2MQTT + Mosquitto) | `smarthome` | `aspects/smarthome/CONTEXT.md` |
| OpenCloud file sync | `opencloud` | `aspects/opencloud/CONTEXT.md` |
| OpenID Connect provider | `pocketid` | `aspects/pocketid/CONTEXT.md` |
| Append-only Gmail backup | `mail` | `aspects/mail/CONTEXT.md` |
| Dependency update dashboard | `renovate` | `aspects/renovate/CONTEXT.md` |
| Local Ollama inference | `ollama` | `aspects/ollama/CONTEXT.md` |
| Static sites / SSG builds | `website` | `archive/website/CONTEXT.md` (when promoted) |

Design history: `docs/plans/archive/2026-09-23-server-homelab-bootstrap-layout.md`. Offline recovery: `docs/homelab-recovery.md`.
