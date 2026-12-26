# Notify (homelab)

Shared Telegram Bot API notification sender (`notify.ts` + `send.sh`) with named chat and forum-topic routing. Runs on Deno with no background daemon, container, or Caddy route; other aspects (`mail`, `backup`, future cross-service digests) invoke `/root/.config/notify/send.sh` with `--route <name>` so bot credentials and chat IDs live in one place.

**Host-local secrets & routes:** Both `/root/.config/notify/telegram-token` (`0600`) and `/root/.config/notify/routes.json` (`0600`) live host-locally under `/root/.config/notify/` (never committed, automatically covered by nightly `restic` backups of `/root/.config`). Unknown route names fail closed rather than falling back to a different chat.

**Features:**
- Named routes mapping to `{ "chatId": "...", "threadId": 123 }` (supporting private chats, private groups, channels, and Telegram forum topics).
- Safe HTML escaping by default (or `--html` for pre-formatted Telegram HTML), optional `--title`, repeatable `--button "Label=https://..."` inline URL buttons, `--silent`, `--skip-empty` (no-op exit `0` when body is empty while still validating routes), automatic 4096-character line-aware splitting, and transient `429`/`5xx` retry backoff.
- Token is held in `Evolu.Redacted` and scrubbed from any error output.

## Deploy & setup

```bash
cd aspects/server
mise run converge
```

1. Create a bot with `@BotFather` in Telegram and copy the bot token.
2. Install the token on `homelab` (never write it into the repo; fish shell syntax):

```fish
read -s -P "Telegram bot token: " token
printf '%s\n' "$token" | ssh root@$SERVER 'install -d -m 700 /root/.config/notify && umask 077 && cat > /root/.config/notify/telegram-token'
set -e token
```

3. Open your bot in Telegram and tap **Start** (and for any group/forum topic, add the bot and send `/ping` or mention `@<bot>` so Telegram's Group Privacy exposes the update), then discover chat and topic IDs:

```bash
mise run notify:discover
```

4. Write `/root/.config/notify/routes.json` (`0600`) on `homelab`:

```bash
ssh root@$SERVER 'umask 077 && cat > /root/.config/notify/routes.json <<EOF
{
  "default": { "chatId": "<your-chat-id>" },
  "mail": { "chatId": "<group-or-chat-id>", "threadId": 2 },
  "digest": { "chatId": "<group-or-chat-id>", "threadId": 3 }
}
EOF'
```

5. Verify routing and delivery:

```bash
mise run notify:routes
mise run notify:test -- --route default --title "Homelab" --message "Telegram notify is live." --button "Open Homelab=https://homelab.xyz/"
```

## Using from other aspects

On `homelab`, call `/root/.config/notify/send.sh`:

```bash
/root/.config/notify/send.sh \
  --route mail \
  --title "Urgent mail" \
  --message "Bank Austria - Card confirmation needed" \
  --button "Open Mail=https://mail.homelab.xyz/?m=129940"
```

Pass `--html` when piping pre-formatted Telegram HTML (for example, digests with inline `<a href="...">` links), or pipe the body on stdin.

For **Beszel** (`https://beszel.homelab.xyz/` -> **Settings > Notifications**), use the same bot token in a Shoutrrr URL:

```text
telegram://<bot-token>@telegram?chats=<chat-id>
```

## Operations

```bash
mise run notify:discover   # list chat IDs and topic threadIds seen by the bot via getUpdates
mise run notify:routes     # show configured routes in /root/.config/notify/routes.json
mise run notify:test       # send a test message (--route, --title, --message, --button, --html, --silent, --dry-run)
```

## Related

- Server routing: `aspects/server/CONTEXT.md`
- Daily Synology backups: `aspects/server/aspects/backup/CONTEXT.md`
- Health monitoring: `aspects/server/aspects/health/CONTEXT.md`
