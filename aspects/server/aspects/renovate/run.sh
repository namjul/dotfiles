#!/usr/bin/env bash
set -euo pipefail

set -a
if [[ -f /etc/environment ]]; then
  # shellcheck disable=SC1091
  . /etc/environment
fi
# shellcheck disable=SC1091
. /root/.config/renovate/env
set +a

start_s="$(date +%s)"
step="init"

report_gatus() {
  local success="$1"
  local error_msg="${2:-}"
  local elapsed="$(( $(date +%s) - start_s ))s"

  if [[ ! -s "${GATUS_TOKEN_FILE}" ]]; then
    echo "renovate: missing Gatus token at ${GATUS_TOKEN_FILE}; skipping heartbeat" >&2
    return 0
  fi

  local token
  token="$(<"${GATUS_TOKEN_FILE}")"
  local url="${GATUS_URL}/api/v1/endpoints/homelab_renovate/external"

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
    echo "renovate: failed to push Gatus heartbeat (${success})" >&2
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
if [[ ! -f "${RENOVATE_SOURCE_DIR:?}/mise.toml" ]]; then
  echo "renovate: missing synced manifests at ${RENOVATE_SOURCE_DIR} (run: mise run converge)" >&2
  exit 1
fi

step="renovate"
report_file="${RENOVATE_CACHE_DIR:?}/report.json"
rm -f "${report_file}"
docker rm -f renovate >/dev/null 2>&1 || true

docker_args=(
  --rm --init
  --name renovate
  --user "1000:${HOMELAB_GID:?}"
  --cap-drop ALL
  --security-opt no-new-privileges:true
  -w /repo
  -e RENOVATE_CONFIG_FILE=/etc/renovate/config.js
  -e LOG_LEVEL="${RENOVATE_LOG_LEVEL:-info}"
  -v /root/.config/renovate/config.js:/etc/renovate/config.js:ro
  -v "${RENOVATE_SOURCE_DIR}:/repo:ro"
  -v "${RENOVATE_CACHE_DIR}:/var/cache/renovate"
)
if [[ -n "${RENOVATE_TOKEN_ENV_FILE:-}" && -s "${RENOVATE_TOKEN_ENV_FILE}" ]]; then
  docker_args+=(--env-file "${RENOVATE_TOKEN_ENV_FILE}")
fi

docker run "${docker_args[@]}" "ghcr.io/renovatebot/renovate:${RENOVATE_VERSION:?}"

step="render"
if [[ ! -s "${report_file}" ]]; then
  echo "renovate: report not generated at ${report_file}" >&2
  exit 1
fi

mkdir -p "${RENOVATE_WWW_DIR:?}"
(
  if [[ -n "${RENOVATE_TOKEN_ENV_FILE:-}" && -s "${RENOVATE_TOKEN_ENV_FILE}" ]]; then
    set -a
    # shellcheck disable=SC1090
    . "${RENOVATE_TOKEN_ENV_FILE}"
    set +a
  fi
  /root/.local/bin/mise exec python -- python3 /root/.config/renovate/render.py \
    --report "${report_file}" \
    --output "${RENOVATE_WWW_DIR}/index.html"
)

install -m 0644 "${report_file}" "${RENOVATE_WWW_DIR}/.report.json.tmp"
mv -f "${RENOVATE_WWW_DIR}/.report.json.tmp" "${RENOVATE_WWW_DIR}/report.json"
