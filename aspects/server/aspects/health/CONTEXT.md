# Gatus health monitoring (homelab)

Runs [Gatus](https://github.com/TwiN/gatus) in Docker on the Pi. Continuous probes live in per-aspect drop-ins under **`$XDG_CONFIG_HOME/health/config/<aspect>.yaml`**; base storage and UI settings are **`00-base.yaml`** in this aspect.

**Edge:** `https://health.homelab.xyz/` via Caddy (`health.caddy`). **Local:** `127.0.0.1:8085` → container port `8080`. **SQLite:** `$XDG_DATA_HOME/health/data.db`.

Each sibling aspect declares its own `[bootstrap.files."/root/.config/health/config/<aspect>.yaml"]` with `source = "health.yaml"` next to its Caddy site. Gatus loads and merges every `*.yaml` in the config directory.

**Alerting:** `00-base.yaml` configures Telegram alerting using `/root/.config/notify/telegram-token` and `/root/.config/notify/routes.json` (preferring route `health`, falling back to `default`), rendered into `compose.env` (`0600`) on converge. Standard 60s probes inherit `failure-threshold: 3`, `success-threshold: 2`, and `send-on-resolved: true`; external heartbeat endpoints (`backup`, `mail`, `renovate`) override to `failure-threshold: 1` and `success-threshold: 1`. If `notify` is not configured yet on a fresh host, Gatus ignores the Telegram provider and continues starting cleanly.

**Retiring an aspect:** bootstrap does not delete removed files. Delete the old probe YAML on the Pi manually (same as stale `/etc/caddy/conf.d/*.caddy`).

## Deploy

```bash
cd aspects/server
mise run converge
```

**`[bootstrap.compose.health]`** depends on Docker and Caddy (internal PKI for HTTPS probes). Container DNS uses **`DNS_SERVER_IP`** so `*.homelab.xyz` resolves via CoreDNS.

## Verify

```bash
mise run health
ssh root@$SERVER 'docker logs health --tail 50'
```