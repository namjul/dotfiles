# Paseo (homelab)

Runs [Paseo](https://paseo.sh/) (`@getpaseo/cli`) natively via two systemd units: `paseo-proxy.service` (standalone [`nono proxy`](https://nono.sh/) on `127.0.0.1:6768` for credential injection with open internet passthrough) and `paseo.service` (`paseo daemon run` on `127.0.0.1:6767`, isolated with systemd mount namespaces: `ProtectSystem=strict`, `ReadWritePaths=`, and `InaccessiblePaths=`). Host state lives at **`$XDG_DATA_HOME/paseo/home`** (`PASEO_HOME`) and project workspaces at **`$XDG_DATA_HOME/paseo/workspace`**. Caddy serves the web UI and WebSocket API at **`https://paseo.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`.

Gatus probes **`https://paseo.homelab.xyz/api/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/paseo.yaml` (source `health.yaml` in this aspect).

This aspect intentionally does **not** install `pi` (`@earendil-works/pi-coding-agent`); `pi`, `.pi/agent/*`, and `.agents/skills` come from applying this dotfiles repo on the Pi. Remote-only tools (`nono`, `npm:@getpaseo/cli`) live in `mise.homelab.toml` so `mise` does not install them on the laptop.

## Deploy

```bash
cd aspects/server
mise run converge
```

`PASEO_PASSWORD` is generated on first converge into `$XDG_DATA_HOME/paseo/password` (`0600`) and templated into `/root/.config/paseo/paseo.env`; `NONO_PROXY_PASS` is generated into `/root/.config/paseo/proxy-pass` (`0600`); `setup-proxy-ca.sh` generates a persistent EC P-256 CA (`proxy-ca.key` in `/root/.config/paseo`, public `ca.crt` + `bundle.crt` in `$XDG_DATA_HOME/paseo/proxy-ca`). No credentials are committed to git.

## First-run setup & verification

1. Create `/root/.config/paseo/secrets.env` (`0600`) on the Pi with the API keys referenced by `nono-profile.jsonc` (`OPENROUTER_API_KEY`, `KAGI_API_TOKEN`, `XAI_API_KEY`), then restart `paseo-proxy.service`:
   ```bash
   ssh -t root@$SERVER 'install -m 600 /dev/null /root/.config/paseo/secrets.env && vim /root/.config/paseo/secrets.env && systemctl restart paseo-proxy.service'
   ```
   `paseo-proxy.service` loads those real keys outside `paseo.service`; `paseo.service` only receives phantom env vars (`=proxied`) and cannot read `/root/.config/paseo`, `/root/.ssh`, `/root/.config/age`, `/etc/caddy`, or other homelab service directories.
2. Check service status and logs: `ssh root@$SERVER 'systemctl status paseo-proxy.service paseo.service --no-pager'` and `mise run aspect:log paseo`.
3. Read the generated daemon password on the Pi: `ssh root@$SERVER 'cat /root/.local/share/paseo/password'`.
4. Open `https://paseo.homelab.xyz/` and sign in with that password (the internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`).
5. Optional remote pairing via Paseo's encrypted relay (for mobile or non-Tailscale clients): `ssh -t root@$SERVER 'PASEO_HOME=/root/.local/share/paseo/home /root/.local/bin/mise exec node npm:@getpaseo/cli -- paseo daemon pair'`.
