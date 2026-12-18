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
  if [[ "${rc}" -eq 0 ]]; then
    report_gatus "true"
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

mkdir -p "${MAIL_DIR}/cur" "${MAIL_DIR}/new" "${MAIL_DIR}/tmp" "${MAIL_STATE_DIR}"

step="sync"
python3 /root/.config/mail/sync.py
