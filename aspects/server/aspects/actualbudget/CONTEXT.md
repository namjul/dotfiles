# Actual Budget (homelab)

Runs Actual Budget in Docker. Host data: **`$XDG_DATA_HOME/actualbudget`**. Caddy serves it at **`https://budget.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The app listens on `127.0.0.1:5006`.

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version is pinned in `mise.toml`. Bump `ACTUAL_VERSION`, then run `mise run converge`.

The `actualbudget` container receives the `homelab` group through `HOMELAB_GID` so the container can read and write the host data directory. Container DNS uses **`DNS_SERVER_IP`** and Caddy's internal root CA is exported to `$XDG_CONFIG_HOME/actualbudget/caddy-root.crt` and mounted at `/etc/ssl/caddy/root.crt` (`NODE_EXTRA_CA_CERTS`) so Actual trusts `https://auth.homelab.xyz` for Pocket ID OIDC. Configure OIDC in Actual's web UI under **Settings -> OpenID** (provider `https://auth.homelab.xyz`, callback `https://budget.homelab.xyz/openid/callback`); no credentials are committed to this repository.

## Migration

Before the first start, copy the legacy data on the Pi from `/srv/square/data/share/actualbudget` into `$XDG_DATA_HOME/actualbudget`. Run this before `mise run converge` or before starting the first container:

```bash
mkdir -p "$XDG_DATA_HOME/actualbudget"
rsync -a /srv/square/data/share/actualbudget/ "$XDG_DATA_HOME/actualbudget/"
chgrp -R homelab "$XDG_DATA_HOME/actualbudget"
chmod 2770 "$XDG_DATA_HOME/actualbudget"
```

Verify the copied data before removing the legacy tree. This repository does not move or delete remote data.

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
