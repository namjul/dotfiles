# Authelia (homelab)

Runs [Authelia](https://www.authelia.com/) in Docker as the homelab OpenID Connect provider. Caddy serves it at **`https://auth.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The portal listens on `127.0.0.1:9091`. **SQLite:** `$XDG_DATA_HOME/authelia/db.sqlite3`. **Config:** `$XDG_CONFIG_HOME/authelia/configuration.yml` (templated from `configuration.yml` in this aspect). **Users:** `$XDG_CONFIG_HOME/authelia/users_database.yml`. **Secrets:** `$XDG_CONFIG_HOME/authelia/secrets/` (`0700`).

Session, storage encryption, reset-password, and OIDC HMAC secrets are injected as `AUTHELIA_*_FILE` variables from `secrets/`. The OIDC issuer signing key (`secrets/jwks.pem`) and each client's PBKDF2 digest (`secrets/<client>_client_digest`) are read by Authelia itself at startup through its template filter (`X_AUTHELIA_CONFIG_FILTERS=template`), so the rendered `configuration.yml` holds no key material and a missing file fails startup with a clear error. Those expressions are wrapped in `{% raw %}` so mise does not render them. No secret is committed to this repository; `secrets/authelia.yml` is sops-encrypted.

One client is registered: `beszel` (redirect `https://beszel.homelab.xyz/api/oauth2-redirect`). Authelia rejects a provider configuration with no clients. Its plaintext secret lives in `secrets/authelia.yml`; Beszel takes it in PocketBase under **Settings -> Users collection -> Options -> OAuth2**.

Sessions persist in Authelia's internal SQLite storage (the default provider), so no Redis is required. No forward-auth rules are defined; `access_control` exists only to satisfy validation. Password reset email is not configured; OIDC clients and the portal are the only entry points.

Gatus probes **`https://auth.homelab.xyz/api/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/authelia.yaml` (source `health.yaml` in this aspect).

## Deploy

First run on a new host:

```bash
cd aspects/server
mise run authelia:keygen        # once: sops secrets/authelia.yml + initial admin
mise run converge               # installs Docker; Authelia fails to start until secrets exist
mise run authelia:hash          # hashes admin password + client secrets on the Pi and saves them back to sops
mise run authelia:push-secrets  # copies secrets, digests, and users_database.yml to the Pi and restarts Authelia
```

`authelia:hash` needs Docker on the Pi to compute the argon2 and PBKDF2 digests, so it runs after the first converge. Commit `secrets/authelia.yml` after `authelia:hash` so future pushes or host rebuilds only need `converge` and `authelia:push-secrets`. Later converges need no re-push.

Compose does not restart Authelia when the mounted `configuration.yml` changes. After editing it and running `mise run converge`, run `ssh root@$SERVER 'docker restart authelia'`.

Add or reset the initial admin by editing `admin_username` / `admin_password` in `secrets/authelia.yml`, then re-running `authelia:hash` and `authelia:push-secrets` (stored hashes are not checked against the plaintext automatically). Additional users can be added directly under `users_database` in `secrets/authelia.yml` (using an argon2 hash from `authelia crypto hash generate argon2`) and pushed with `authelia:push-secrets`.

## Adding an OIDC client

Append a client to `identity_providers.oidc.clients` in `configuration.yml`, using a PBKDF2 digest rather than the plaintext secret. Add `<client>_client_secret` to `secrets/authelia.yml`, add `<client>` to `clients` in `authelia:hash`, add an `install_file` line in `authelia:push-secrets` to copy `<client>_client_digest` to `$XDG_CONFIG_HOME/authelia/secrets/<client>_client_digest`, and reference it in the client block as `client_secret: '{% raw %}{{ secret "/secrets/<client>_client_digest" }}{% endraw %}'`. Then run `authelia:hash`, `authelia:push-secrets`, and `converge`. If generating a digest manually, set `AUTHELIA_VERSION` from `mise.toml` first:

```bash
docker run --rm "authelia/authelia:${AUTHELIA_VERSION}" authelia crypto hash generate pbkdf2 --password '<client-secret>' | sed -e 's/^Digest: //'
```

The CLI prefixes its output with `Digest: `; strip it before storing, or Authelia rejects the value as plaintext.

Redirect URIs must match exactly, including any query string. Authelia's issuer, discovery, token, and userinfo endpoints are all served from `https://auth.homelab.xyz`. Clients should request `openid`, `profile`, `email`, and `groups`; `groups` is needed for `admin_groups`-style mappings elsewhere.

## Verify

```bash
mise run health
ssh root@$SERVER 'docker logs authelia --tail 50'
ssh root@$SERVER 'docker exec authelia authelia config validate'
```

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.
