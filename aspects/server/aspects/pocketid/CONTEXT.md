# Pocket ID (homelab)

Runs [Pocket ID](https://pocket-id.org/) in Docker as the homelab passkey-only OpenID Connect provider. Caddy serves it at **`https://auth.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The container listens on `127.0.0.1:1411`. **Data (SQLite + uploads):** `$XDG_DATA_HOME/pocketid`. **Cache:** `$XDG_CACHE_HOME/pocketid`. **Secrets:** `$XDG_CONFIG_HOME/pocketid/secrets/encryption_key` (`0640`, group `homelab`).

The v3 image is distroless and runs rootless as `65532:HOMELAB_GID`, matching the `homelab` group on the data, cache, and secrets directories so root and backups retain read/write access without host UID remapping. `ENCRYPTION_KEY_FILE` points to `/secrets/encryption_key`; no secret is committed to this repository (`secrets/pocketid.yml` is sops-encrypted).

Gatus probes **`https://auth.homelab.xyz/healthz`** via the drop-in at `$XDG_CONFIG_HOME/health/config/pocketid.yaml` (source `health.yaml` in this aspect).

## Deploy

First run on a new host:

```bash
cd aspects/server
mise run pocketid:keygen        # once: sops secrets/pocketid.yml
mise run pocketid:push-secrets  # copies encryption_key to the Pi
mise run converge               # starts Pocket ID and configures Caddy + Gatus
```

Commit `secrets/pocketid.yml` after `pocketid:keygen` so host rebuilds only need `pocketid:push-secrets` and `converge` (plus restoring `$XDG_DATA_HOME/pocketid` from `backup` or completing first-run setup below). Later converges need no re-push.

## First-run setup and OIDC clients

Users, groups, and OIDC clients live in Pocket ID's SQLite database under `$XDG_DATA_HOME/pocketid` (included in daily `backup` snapshots).

1. Open `https://auth.homelab.xyz/signup/setup` and create the initial administrator account with a passkey.
2. Under **User Groups**, create `admins` and `users` and assign users accordingly (OpenCloud maps the `groups` claim from these names in `aspects/opencloud/proxy.yaml`).
3. Under **OIDC Clients**, register the homelab clients:
   - **Beszel**: confidential client, callback URL `https://beszel.homelab.xyz/api/oauth2-redirect`. Paste the generated Client ID and Client Secret into Beszel's PocketBase UI under **Settings -> Users collection -> Options -> OAuth2** (issuer `https://auth.homelab.xyz`).
   - **OpenCloud**: public client (PKCE enabled), Client ID `opencloud-web`, callback URLs `https://opencloud.homelab.xyz/`, `https://opencloud.homelab.xyz/oidc-callback.html`, and `https://opencloud.homelab.xyz/oidc-silent-redirect.html`.
   - **OpenCloud Android**: public client (PKCE enabled), Client ID `OpenCloudAndroid`, callback URL `oc://android.opencloud.eu`.
   - **OpenCloud Desktop**: public client (PKCE enabled), Client ID `OpenCloudDesktop`, callback URLs `http://127.0.0.1` and `http://localhost`.
   - **Actual Budget**: confidential client, callback URL `https://budget.homelab.xyz/openid/callback`. Configure in Actual's UI under **Settings -> OpenID** (issuer `https://auth.homelab.xyz`).
   - **SilverBullet**: confidential client, callback URL `https://silverbullet.homelab.xyz/.auth/central/oidc/callback`. Configure in SilverBullet's Dashboard (`/.dashboard`, issuer `https://auth.homelab.xyz`).
   - **Nogon**: confidential client, callback URL `https://nogon.homelab.xyz/api/oauth/callback?provider=oidc`. Put `NOGON__SERVER__OAUTH__OIDC__CLIENT_ID` and `NOGON__SERVER__OAUTH__OIDC__CLIENT_SECRET` in host-local `/root/.config/nogon/secrets.env` (`0600`), then run `mise run converge`.
   - **Mail**: confidential client, callback URL `https://mail.homelab.xyz/callback`. Put `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, and a random `OIDC_AUTH_SECRET` in host-local `/root/.config/mail/oidc.env` (`0600`), then restart `mail-web.service`.

## Verify

```bash
mise run health
ssh root@$SERVER 'docker logs pocketid --tail 50'
```

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
