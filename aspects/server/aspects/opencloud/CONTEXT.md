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

## Authentication (Pocket ID OIDC)

OpenCloud disables its built-in IDP (`OC_EXCLUDE_RUN_SERVICES=idp`) and authenticates through Pocket ID at **`https://auth.homelab.xyz`** using the public PKCE client `opencloud-web` (no client secret). Access tokens are verified via Pocket ID's userinfo endpoint (`PROXY_OIDC_ACCESS_TOKEN_VERIFY_METHOD=none`), accounts are matched by `email` (`mail`) and auto-provisioned on first login, and `csp.yaml` allows browser requests and silent-refresh iframes to `auth.homelab.xyz`.

Roles are mapped from Pocket ID's `groups` claim in `proxy.yaml`: `admins` -> `admin`, `users` -> `user`. If OpenCloud was initialized before enabling OIDC and does not switch to Pocket ID after converging, inspect or remove `$XDG_DATA_HOME/opencloud/config/opencloud.yaml` and restart the container.

Each OpenCloud client has a fixed client ID, so the Android (`OpenCloudAndroid`, redirect `oc://android.opencloud.eu`) and Desktop (`OpenCloudDesktop`, redirects `http://127.0.0.1` and `http://localhost`) apps are registered as their own public clients in Pocket ID, not `opencloud-web`; the iOS (`OpenCloudIOS`) ID is not registered until that app is used. Native apps discover their scopes through WebFinger, and `compose.yaml` widens both defaults to include `groups` so role assignment matches the web app.

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
