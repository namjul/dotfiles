#!/usr/bin/env bash
set -euo pipefail

set -a
if [[ -f /etc/environment ]]; then
  # shellcheck disable=SC1091
  . /etc/environment
fi
# shellcheck disable=SC1091
. /root/.config/backup/env
set +a

start_s="$(date +%s)"
step="init"

report_gatus() {
  local success="$1"
  local error_msg="${2:-}"
  local elapsed="$(( $(date +%s) - start_s ))s"

  if [[ ! -s "${GATUS_TOKEN_FILE}" ]]; then
    echo "backup: missing Gatus token at ${GATUS_TOKEN_FILE}; skipping heartbeat" >&2
    return 0
  fi

  local token
  token="$(<"${GATUS_TOKEN_FILE}")"
  local url="${GATUS_URL}/api/v1/endpoints/homelab_backup/external"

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
    echo "backup: failed to push Gatus heartbeat (${success})" >&2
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

restic_cmd() {
  /root/.local/bin/mise exec restic -- restic -o "sftp.args=-F ${BACKUP_SSH_CONFIG}" "$@"
}

step="preflight"
if [[ ! -s "${RESTIC_PASSWORD_FILE}" ]]; then
  echo "backup: missing repository password at ${RESTIC_PASSWORD_FILE} (run: mise run backup:push-secrets)" >&2
  exit 1
fi

if [[ ! -s /root/.config/backup/id_ed25519 ]]; then
  echo "backup: missing SSH key at /root/.config/backup/id_ed25519 (run: mise run backup:push-secrets)" >&2
  exit 1
fi

mkdir -p "${RESTIC_CACHE_DIR}"

step="backup"
restic_cmd backup \
  --verbose=1 \
  --one-file-system \
  --host homelab \
  "${XDG_DATA_HOME:?}" \
  "${XDG_CONFIG_HOME:?}"

step="forget-prune"
restic_cmd forget \
  --prune \
  --keep-daily "${BACKUP_KEEP_DAILY}" \
  --keep-weekly "${BACKUP_KEEP_WEEKLY}" \
  --keep-monthly "${BACKUP_KEEP_MONTHLY}"

step="check"
if [[ "$(date +%u)" -eq 7 ]]; then
  restic_cmd check --read-data-subset=5%
else
  restic_cmd check
fi
