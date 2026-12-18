#!/bin/sh
set -eu

dir="/root/.config/renovate"
token_file="${dir}/gatus-token"

mkdir -p "${dir}"
chmod 700 "${dir}"

if [ ! -s "${token_file}" ]; then
  (
    umask 077
    od -An -tx1 -N 24 /dev/urandom | tr -dc a-f0-9 > "${token_file}"
  )
fi

cat "${token_file}"
