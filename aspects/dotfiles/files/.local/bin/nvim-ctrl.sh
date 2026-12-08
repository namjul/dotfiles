#!/usr/bin/env bash

# send command to all registered interactive nvim instances
# run `nvim-ctrl.sh 'set background=dark'`
# see: https://github.com/chmln/nvim-ctrl/issues/1

cmd=$1
registry_dir="${XDG_RUNTIME_DIR:-/tmp}/nvim-instances"
pids=()

notify_server() {
  local entry=$1 server=''
  IFS= read -r server <"$entry" || true
  # Probe: stale entries can outlive a crashed or wedged nvim; prune and skip.
  if [[ -z "$server" || ! -S "$server" ]] || ! timeout 0.2 nvim --server "$server" --remote-expr "1+1" >/dev/null 2>&1; then
    rm -f "$entry"
    return 0
  fi
  # Command: only sent after a responsive server is confirmed.
  timeout 2 nvim --server "$server" --remote-expr "execute('$cmd')" >/dev/null 2>&1 || true
}

for entry in "$registry_dir"/*; do
  [[ -f "$entry" ]] || continue
  notify_server "$entry" &
  pids+=($!)
done

for pid in "${pids[@]}"; do
  wait "$pid" 2>/dev/null || true
done
