# Aspect index (homelab)

Runs [Glance](https://github.com/glanceapp/glance) in Docker (`docker.io/glanceapp/glance`, pinned by `GLANCE_VERSION` in `mise.toml`) as a minimal aspect index served by Caddy at **`https://homelab.xyz/`** (`index.caddy`). The container listens on `127.0.0.1:8094` (container port `8080`) with no Docker socket, no writable data volume, and no host filesystem mounts.

On every `mise run converge`, `render.py` generates **`$XDG_CONFIG_HOME/index/config/glance.yml`** deterministically from active web aspects in `.mise/conf.d/*` and their `caddyfile` hostnames (excluding non-UI aspects without a Caddy site). Because `$XDG_CONFIG_HOME/index/config` is mounted as a read-only directory at `/app/config` and output contains no timestamps, converging with unchanged aspects writes identical bytes and config updates reload in Glance without a container restart.

**Scope boundaries:** Glance is configured with `bookmarks` (active web aspects), a `weather` widget (`WEATHER_LOCATION` in `mise.toml`, metric/24h via Open-Meteo), and one read-only `custom-api` widget querying **`https://health.homelab.xyz/api/v1/endpoints/statuses`** (trusting Caddy's internal root CA via `/etc/ssl/caddy/root.crt` and `SSL_CERT_DIR`, with `dns` set to `DNS_SERVER_IP`). Glance's `monitor`, `server-stats`, `docker-containers`, and `releases` widgets are intentionally omitted so `health` (Gatus), `beszel`, and `renovate` remain the sole sources of truth.

Gatus probes **`https://homelab.xyz/`** via the drop-in at `$XDG_CONFIG_HOME/health/config/index.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

## Verify

```bash
python3 -m unittest aspects/server/aspects/index/render_test.py -v
getent hosts homelab.xyz
curl -sk -o /dev/null -w '%{http_code}\n' https://homelab.xyz/
ssh root@$SERVER 'docker ps --filter name=index'
mise run health
```
