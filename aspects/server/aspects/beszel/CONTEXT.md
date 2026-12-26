# Beszel (homelab)

Runs [Beszel](https://beszel.dev/) (hub + local agent) in Docker for host disk usage, CPU/RAM/I/O, and Docker container metrics. Host data: **`$XDG_DATA_HOME/beszel/data`**; hub↔agent Unix socket: **`$XDG_DATA_HOME/beszel/socket`**. Caddy serves the web UI at **`https://beszel.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The hub listens on `127.0.0.1:8091` (container port `8090`).

Gatus probes **`https://beszel.homelab.xyz/api/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/beszel.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version for both `beszel` and `beszel-agent` is pinned in `mise.toml` (`BESZEL_VERSION`). Bump `BESZEL_VERSION`, then run `mise run converge`.

`beszel-agent` runs the `-alpine` image (bundling `smartctl`) with `network_mode: host`, `/dev/nvme0` mapped plus `SYS_RAWIO`/`SYS_ADMIN` for NVMe S.M.A.R.T. monitoring, `/var/run/docker.sock:ro` for container metrics, and `/var/run/dbus/system_bus_socket:ro` for systemd unit metrics (`SKIP_SYSTEMD_LOGS=true` because journal logs are not collected), listens on `/beszel_socket/beszel.sock`, and receives the hub's public key via `BESZEL_KEY` in `compose.env` (derived on the host from `$XDG_DATA_HOME/beszel/data/id_ed25519` with `ssh-keygen -y`, generating the keypair first on a new host).

## First-run setup

1. Open `https://beszel.homelab.xyz/` and create the initial administrator account (no credentials are stored in this repository).
2. Click **Add System**, name it `homelab`, and set **Host / IP** to `/beszel_socket/beszel.sock`.

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
