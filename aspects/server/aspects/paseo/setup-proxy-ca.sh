#!/usr/bin/env bash
# Provision a persistent EC P-256 CA for nono proxy and a combined trust bundle.
# Private key stays in /root/.config/paseo (hidden from paseo.service); public
# certs live in /root/.local/share/paseo/proxy-ca (read-only to paseo.service).
set -euo pipefail
umask 077

KEY_DIR="/root/.config/paseo"
CA_KEY="${KEY_DIR}/proxy-ca.key"
PUB_DIR="/root/.local/share/paseo/proxy-ca"
CA_CERT="${PUB_DIR}/ca.crt"
BUNDLE="${PUB_DIR}/bundle.crt"
SYS_ROOTS="/etc/ssl/certs/ca-certificates.crt"

mkdir -p "${KEY_DIR}" "${PUB_DIR}"
chmod 700 "${KEY_DIR}"
chmod 755 "${PUB_DIR}"

tmp="$(mktemp -d "${KEY_DIR}/.ca.XXXXXX")"
trap 'rm -rf "${tmp}"' EXIT

cert="${CA_CERT}"
if [[ ! -s "${CA_CERT}" ]] || [[ ! -s "${CA_KEY}" ]] || ! openssl x509 -in "${CA_CERT}" -checkend 86400 >/dev/null 2>&1; then
  # Must be EC P-256 in PKCS#8: nono rejects RSA with WrongAlgorithm.
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -nodes -keyout "${tmp}/ca.key" -out "${tmp}/ca.crt" -days 365 \
    -subj '/CN=nono proxy (homelab)' -addext 'basicConstraints=critical,CA:TRUE' 2>/dev/null
  chmod 600 "${tmp}/ca.key"
  chmod 644 "${tmp}/ca.crt"
  cert="${tmp}/ca.crt"
fi

{
  cat "${SYS_ROOTS}"
  printf '\n'
  cat "${cert}"
} > "${tmp}/bundle.crt"
chmod 644 "${tmp}/bundle.crt"

if [[ "${cert}" == "${tmp}/ca.crt" ]]; then
  mv -f "${tmp}/ca.key" "${CA_KEY}"
  mv -f "${tmp}/ca.crt" "${CA_CERT}"
fi
mv -f "${tmp}/bundle.crt" "${BUNDLE}"
