# Nogon (homelab)

Runs [Nogon](https://github.com/asciimoo/nogon) (private personal search) in Docker. Host data: **`$XDG_DATA_HOME/nogon`**. Caddy serves it at **`https://nogon.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. The app listens on `127.0.0.1:4433`.

Gatus probes **`https://nogon.homelab.xyz/health`** via the drop-in at `$XDG_CONFIG_HOME/health/config/nogon.yaml` (source `health.yaml` in this aspect).

## Deploy

```bash
cd aspects/server
mise run converge
```

The image version is pinned in `mise.toml`. Bump `NOGON_VERSION`, then run `mise run converge`.

The `nogon` container receives the `homelab` group through `HOMELAB_GID` so the non-root image user can read and write the host data directory. Static configuration lives in `config.yml` (templated to `$XDG_CONFIG_HOME/nogon/config.yml`, mounted read-only at `/etc/nogon/config.yml` via `NOGON_CONFIG`; its SHA-256 is passed via `NOGON_CONFIG_SHA256` so Compose recreates the container on config changes). `config.yml` overrides Nogon's UI-written `config.web.yml` per key while leaving unowned UI preferences and `rules.json` in `$XDG_DATA_HOME/nogon` intact. Container DNS uses **`DNS_SERVER_IP`** and Caddy's internal root CA is exported to `$XDG_CONFIG_HOME/nogon/caddy-root.crt` (`homelab` group, `0640`) and mounted at `/etc/ssl/caddy/root.crt` with `SSL_CERT_DIR=/etc/ssl/certs:/etc/ssl/caddy` so Nogon trusts `https://auth.homelab.xyz` for Pocket ID OIDC (callback `https://nogon.homelab.xyz/api/oauth/callback?provider=oidc`). Populate host-local `/root/.config/nogon/secrets.env` (`0600`) with `NOGON__SERVER__OAUTH__OIDC__CLIENT_ID` and `NOGON__SERVER__OAUTH__OIDC__CLIENT_SECRET` before converging; no credentials are committed to this repository.

SilverBullet's `memex` space (`$XDG_DATA_HOME/silverbullet/memex`) is mounted read-only at `/watch/memex` and declared under `indexer.directories` in `config.yml` (`label: memex`, `user: nam`, `filetypes: [md, txt, pdf]`, `delete_on_remove: true`).

Semantic search is declared under `semantic_search` in `config.yml` against the sibling `ollama` container (`http://ollama:11434/v1/embeddings` on the shared `ollama` Docker network, using `nomic-embed-text` at 768 dimensions with `search_query: ` / `search_document: ` prefixes).

## Reindex

After changing embedding model, dimension, or language settings, converge (`mise run converge`) and rebuild the index with the admin access token from Nogon's `/profile` page:

```bash
ssh root@homelab 'docker exec -e NOGON__APP__ACCESS_TOKEN=<token> nogon nogon reindex --client-timeout 0'
```

For large indexes on the Pi, prefix the remote command with `systemd-run --unit=nogon-reindex` so it survives SSH disconnects, and follow progress with `mise run aspect:logs nogon`.

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.

## Ideas

- Periodic `nogon import rss` loop (systemd timer) over a curated list of RSS/Atom feed URLs (`--label rss`) to build a searchable full-text feed archive.