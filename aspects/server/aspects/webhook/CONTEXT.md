# Webhook (homelab)

Runs Debian's `webhook` (`adnanh/webhook`) bound strictly to loopback (`127.0.0.1:8097`) for token-gated inbound triggers — currently `git`'s `post-receive` hook deploying opted-in Git repos on pushes to `main`.

**Explicit opt-in per aspect:** Each app aspect opts into `git-deploy` by dropping a one-line file at `/root/.config/webhook/git-repos/<repo>` containing the systemd unit to restart (e.g. `rss-web.service`). On a push to `main` of `<repo>.git`, `/usr/local/lib/git-deploy` updates `$XDG_STATE_HOME/<repo>` and restarts that unit, streaming output synchronously back to `git push`. Repos without a drop-in file are ignored cleanly.

**Config & token:**
- Hook definitions live in `/root/.config/webhook/hooks.yaml` (`0600 root:root`).
- Host-local shared token lives in `/root/.config/webhook/token` (`0640 root:homelab`), generated once on the Pi by `token.sh` (same pattern as `gatus-token.sh`) so `git`'s unprivileged `post-receive` hook can authenticate without secrets in Git.
- Loopback-only by default (no Caddy site, no DNS record, no external exposure).

## Operate

```bash
mise run aspect:logs webhook
```

## Related

- Bare Git host & `post-receive` hook: `aspects/server/aspects/git/CONTEXT.md`
- Outbound notifications: `aspects/server/aspects/notify/CONTEXT.md`
