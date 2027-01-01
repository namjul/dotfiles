#!/usr/bin/env bash
set -euo pipefail

set -a
if [[ -f /etc/environment ]]; then
  # shellcheck disable=SC1091
  . /etc/environment
fi
# shellcheck disable=SC1091
. /root/.config/mail/env
set +a

exec 9>/run/homelab-mail.lock
if ! flock -n 9; then
  echo "mail: another sync is already running; exiting" >&2
  exit 0
fi

start_s="$(date +%s)"
step="init"
err_file="$(mktemp)"

report_gatus() {
  local success="$1"
  local error_msg="${2:-}"
  local elapsed="$(( $(date +%s) - start_s ))s"

  if [[ ! -s "${GATUS_TOKEN_FILE}" ]]; then
    echo "mail: missing Gatus token at ${GATUS_TOKEN_FILE}; skipping heartbeat" >&2
    return 0
  fi

  local token
  token="$(<"${GATUS_TOKEN_FILE}")"
  local url="${GATUS_URL}/api/v1/endpoints/homelab_mail/external"

  local curl_args=(
    -fsS --max-time 10 -X POST -G
    -H "Authorization: Bearer ${token}"
    --data-urlencode "success=${success}"
    --data-urlencode "duration=${elapsed}"
  )
  if [[ -n "${error_msg}" ]]; then
    curl_args+=(--data-urlencode "error=${error_msg}")
  fi

  if ! curl "${curl_args[@]}" "${url}" >/dev/null; then
    echo "mail: failed to push Gatus heartbeat (${success})" >&2
  fi
}

on_exit() {
  local rc=$?
  local err_detail=""
  if [[ -n "${err_file:-}" && -s "${err_file}" ]]; then
    IFS= read -r err_detail < "${err_file}" || true
    err_detail="${err_detail:0:240}"
  fi
  rm -f "${err_file:-}"
  if [[ "${rc}" -eq 0 ]]; then
    report_gatus "true"
  elif [[ -n "${err_detail}" ]]; then
    report_gatus "false" "${err_detail} (exit ${rc})"
  else
    report_gatus "false" "failed during ${step} (exit ${rc})"
  fi
}
trap on_exit EXIT

step="preflight"
if [[ ! -s "${MAIL_PASSWORD_FILE}" ]]; then
  echo "mail: missing Gmail App Password at ${MAIL_PASSWORD_FILE} (run: mise run mail:push-secrets)" >&2
  exit 1
fi

MAIL_APP_DIR="${XDG_STATE_HOME:-/root/.local/state}/mail"

mkdir -p "${MAIL_DIR}/cur" "${MAIL_DIR}/new" "${MAIL_DIR}/tmp" "${MAIL_STATE_DIR}"

step="sync"
MAIL_ERROR_FILE="${err_file}" /root/.local/bin/mise exec deno -- deno run \
  --config="${MAIL_APP_DIR}/deno.json" \
  --allow-net="${MAIL_IMAP_HOST:-imap.gmail.com}:${MAIL_IMAP_PORT:-993}" \
  --allow-env \
  --allow-sys=hostname \
  --allow-read="${MAIL_APP_DIR},${MAIL_DIR},${MAIL_STATE_DIR},${MAIL_PASSWORD_FILE},${err_file}" \
  --allow-write="${MAIL_DIR},${MAIL_STATE_DIR},${err_file}" \
  "${MAIL_APP_DIR}/sync.ts"

step="index"
MAIL_ERROR_FILE="${err_file}" /root/.local/bin/mise exec deno -- deno run \
  --config="${MAIL_APP_DIR}/deno.json" \
  --allow-env \
  --allow-read="${MAIL_APP_DIR},${MAIL_DIR},${XDG_DATA_HOME}/mail/index,${err_file}" \
  --allow-write="${XDG_DATA_HOME}/mail/index,${err_file}" \
  "${MAIL_APP_DIR}/store.ts"

step="classify"
if [[ -s "${MAIL_CLASSIFY_API_KEY_FILE:-}" ]]; then
  if ! /root/.local/bin/mise exec deno -- deno run \
    --config="${MAIL_APP_DIR}/deno.json" \
    --allow-net="openrouter.ai,127.0.0.1:11434" \
    --allow-env \
    --allow-read="${MAIL_APP_DIR},${MAIL_DIR},${XDG_DATA_HOME}/mail/index,${MAIL_CLASSIFY_API_KEY_FILE}" \
    --allow-write="${XDG_DATA_HOME}/mail/index" \
    "${MAIL_APP_DIR}/classify.ts" \
    --since-days "${MAIL_CLASSIFY_WINDOW_DAYS:-90}" \
    --limit "${MAIL_CLASSIFY_BATCH_LIMIT:-100}"; then
    echo "mail: classify failed (non-fatal; backup and index succeeded; will retry next run)" >&2
  fi
else
  echo "mail: skipping classify (missing ${MAIL_CLASSIFY_API_KEY_FILE:-MAIL_CLASSIFY_API_KEY_FILE})" >&2
fi
