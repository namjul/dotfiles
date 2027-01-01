#!/bin/sh
set -e

SESSION=dotfiles

attach() {
  if [ -n "$TMUX" ]; then
    tmux switch-client -t "=$SESSION:$1"
  else
    tmux attach -t "=$SESSION:$1"
  fi
}

if tmux has-session -t "=$SESSION" 2>/dev/null; then
  attach dev
  exit 0
fi

WIDTH=$(tput cols 2>/dev/null || echo 200)
HEIGHT=$(tput lines 2>/dev/null || echo 50)

# Main window: nvim on the left, pi on the right, shell at the bottom.
EDITOR_PANE=$(tmux new-session -d -s "$SESSION" -n dev -c "$PWD" \
  -x "$WIDTH" -y "$HEIGHT" -P -F '#{pane_id}')

tmux split-window -v -p 15 -t "$EDITOR_PANE" -c "$PWD"
AI_PANE=$(tmux split-window -h -p 30 -t "$EDITOR_PANE" -c "$PWD" \
  -P -F '#{pane_id}')

tmux select-pane -t "$EDITOR_PANE" -T editor
tmux select-pane -t "$AI_PANE" -T pi

tmux send-keys -t "$EDITOR_PANE" "${EDITOR:-nvim} ." Enter
tmux send-keys -t "$AI_PANE" "pi" Enter
tmux select-pane -t "$EDITOR_PANE"

attach dev
