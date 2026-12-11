# OpenCloud (homelab)

Runs [OpenCloud](https://docs.opencloud.eu/) in Docker as a single container. Host config and data live under **`$XDG_DATA_HOME/opencloud/config`** (mounted at `/etc/opencloud`) and **`$XDG_DATA_HOME/opencloud/data`** (mounted at `/var/lib/opencloud`). Caddy serves it at **`https://opencloud.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The container listens on `127.0.0.1:9200`.

Container DNS uses **`DNS_SERVER_IP`** so `opencloud.homelab.xyz` resolves via CoreDNS, and Caddy's internal root CA is exported to `$XDG_CONFIG_HOME/opencloud/caddy-root.crt` (`homelab` group, `0640`) and mounted at `/etc/ssl/caddy/root.crt` with `SSL_CERT_DIR=/etc/ssl/certs:/etc/ssl/caddy` so OpenCloud verifies internal OIDC loopback TLS without `OC_INSECURE=true`.

Gatus probes **`https://opencloud.homelab.xyz/config.json`** via the drop-in at `$XDG_CONFIG_HOME/health/config/opencloud.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version is pinned in `mise.toml` (`OPENCLOUD_VERSION`). The container runs as `1000:HOMELAB_GID` so it can read and write the `homelab`-group host directories (`2770`).

## First-run admin password

No credentials are committed to this repository. On first boot (`opencloud init`), OpenCloud either reads `IDM_ADMIN_PASSWORD` from an optional host-local `/root/.config/opencloud/secrets.env` (`0600`) or generates a random password and prints it once in the container logs:

```bash
ssh root@$SERVER 'docker logs opencloud'
```

After initialization, change the password in the web UI (*Settings > Security*) or reset it via:

```bash
ssh -t root@$SERVER 'docker exec -it opencloud opencloud idm resetpassword'
```

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
