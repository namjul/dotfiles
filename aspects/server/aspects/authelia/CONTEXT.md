# Authelia (homelab)

Runs [Authelia](https://www.authelia.com/) in Docker as the homelab OpenID Connect provider. Caddy serves it at **`https://auth.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The portal listens on `127.0.0.1:9091`. **SQLite:** `$XDG_DATA_HOME/authelia/db.sqlite3`. **Config:** `$XDG_CONFIG_HOME/authelia/configuration.yml` (templated from `configuration.yml` in this aspect). **Users:** `$XDG_DATA_HOME/authelia/users_database.yml` (host-owned state, backed up by `backup`, never overwritten by `converge` or `authelia:push-secrets`). **Secrets:** `$XDG_CONFIG_HOME/authelia/secrets/` (`0700`).

Session, storage encryption, reset-password, and OIDC HMAC secrets are injected as `AUTHELIA_*_FILE` variables from `secrets/`. The OIDC issuer signing key (`secrets/jwks.pem`) and each client's PBKDF2 digest (`secrets/<client>_client_digest`) are read by Authelia itself at startup through its template filter (`X_AUTHELIA_CONFIG_FILTERS=template`), so the rendered `configuration.yml` holds no key material and a missing file fails startup with a clear error. Those expressions are wrapped in `{% raw %}` so mise does not render them. No secret is committed to this repository; `secrets/authelia.yml` is sops-encrypted.

Three clients are registered: `beszel` (confidential, redirect `https://beszel.homelab.xyz/api/oauth2-redirect`), `opencloud-web` (public PKCE, no client secret, redirects under `https://opencloud.homelab.xyz/`), and `OpenCloudAndroid` (public PKCE, redirect `oc://android.opencloud.eu`, the client ID OpenCloud's Android app hard-codes). Authelia rejects a provider configuration with no clients. Plaintext secrets live only in `secrets/authelia.yml`: Beszel's goes into PocketBase under **Settings -> Users collection -> Options -> OAuth2**. Each client's digest is a PBKDF2 hash of that secret, produced by `authelia:hash`.

Sessions persist in Authelia's internal SQLite storage (the default provider), so no Redis is required. No forward-auth rules are defined; `access_control` exists only to satisfy validation. Password reset email is not configured; OIDC clients and the portal are the only entry points.

Gatus probes **`https://auth.homelab.xyz/api/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/authelia.yaml` (source `health.yaml` in this aspect).

## Deploy

First run on a new host:

```bash
cd aspects/server
mise run authelia:keygen        # once: sops secrets/authelia.yml
mise run converge               # installs Docker; Authelia fails to start until secrets and users exist
mise run authelia:hash          # hashes client secrets on the Pi and saves digests back to sops
mise run authelia:push-secrets  # copies secrets and client digests to the Pi
```

`authelia:hash` needs Docker on the Pi to compute client PBKDF2 digests, so it runs after the first converge. Commit `secrets/authelia.yml` after `authelia:hash` so future pushes or host rebuilds only need `converge` and `authelia:push-secrets` (plus restoring `users_database.yml` from `backup` or creating the first user below). Later converges need no re-push.

Authelia reads `configuration.yml` only at startup, and compose does not restart the container when the bind-mounted file changes, so a `final` hook in `mise.toml` digests the rendered file against `$XDG_STATE_HOME/authelia/configuration.sha256` and restarts Authelia itself when the digest differs. `mise run converge` alone therefore applies configuration edits; if the container does not stay running with the new file, the hook prints the last log lines and fails the converge.

## Users

`$XDG_DATA_HOME/authelia/users_database.yml` is host-owned state (included in daily `backup` snapshots) and is never touched by `converge` or `authelia:push-secrets`.

To add a user (or reset a password) on the Pi:

1. Generate an argon2 hash (copy everything after `Digest: `):
   ```bash
   ssh -t root@$SERVER "docker run --rm -it authelia/authelia:${AUTHELIA_VERSION} authelia crypto hash generate argon2"
   ```
   (When the container is already running, `ssh -t root@$SERVER 'docker exec -it authelia authelia crypto hash generate argon2'` works too.)
2. Add or edit the user in `/root/.local/share/authelia/users_database.yml` (`chmod 600` on first creation):
   ```yaml
   users:
     alice:
       displayname: 'Alice'
       email: 'alice@homelab.xyz'
       password: '$argon2id$...'
       groups:
         - users # or admins
   ```
3. Restart Authelia so it reloads the file:
   ```bash
   ssh root@$SERVER 'docker restart authelia'
   ```

To remove a user, delete their entry from `/root/.local/share/authelia/users_database.yml` and restart Authelia.

## Adding an OIDC client

Append a client to `identity_providers.oidc.clients` in `configuration.yml`, using a PBKDF2 digest rather than the plaintext secret. Add `<client>_client_secret` to `secrets/authelia.yml` (`mise run authelia:client-secret` generates one), add `<client>` to `clients` in `authelia:hash`, add an `install_file` line in `authelia:push-secrets` to copy `<client>_client_digest` to `$XDG_CONFIG_HOME/authelia/secrets/<client>_client_digest`, and reference it in the client block as `client_secret: '{% raw %}{{ secret "/secrets/<client>_client_digest" }}{% endraw %}'`. Then run `authelia:hash`, `authelia:push-secrets`, and `converge`. If generating a digest manually, set `AUTHELIA_VERSION` from `mise.toml` first:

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
