#!/usr/bin/env bash
set -euo pipefail

set -a
if [[ -f /etc/environment ]]; then
  # shellcheck disable=SC1091
  . /etc/environment
fi
if [[ -f /root/.config/notify/env ]]; then
  # shellcheck disable=SC1091
  . /root/.config/notify/env
fi
set +a

exec /root/.local/bin/mise exec deno -- deno run \
  --config=/root/.config/notify/deno.json \
  --allow-net="api.telegram.org" \
  --allow-env \
  --allow-read="/root/.config/notify" \
  /root/.config/notify/notify.ts "$@"
