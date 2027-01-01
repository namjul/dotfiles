#!/bin/sh
set -eu

dir="/root/.config/webhook"
token_file="${dir}/token"

mkdir -p "${dir}"
chown root:homelab "${dir}"
chmod 750 "${dir}"

if [ ! -s "${token_file}" ]; then
  (
    umask 027
    od -An -tx1 -N 24 /dev/urandom | tr -dc a-f0-9 > "${token_file}"
  )
  chown root:homelab "${token_file}"
  chmod 640 "${token_file}"
fi

cat "${token_file}"
