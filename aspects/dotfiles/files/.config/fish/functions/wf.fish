# Create or switch to the tmux session for a checkout, named after its folder.
# Usage: wf [<path>]
function wf --description 'Tmux session for <path> (default ~/code/wienfluss)'
  if test -z "$TMUX"
    echo "You must start tmux to use wf."
    return 1
  end

  set -l dir "$HOME/code/wienfluss"
  if test -n "$argv[1]"
    set dir (string replace -r '^~(?=/|$)' "$HOME" -- "$argv[1]")
  end
  set dir (path resolve -- "$dir")

  if not test -d "$dir"
    echo "wf: no such directory: $dir" >&2
    return 1
  end

  set -l session (basename "$dir" | string replace -ra '[.:]' '-')

  if tmux has-session -t "=$session" 2>/dev/null
    tmux switch-client -t "=$session"
    return 0
  end

  tmux new-session -d -s "$session" -c "$dir" -n "$session" p
  tmux switch-client -t "=$session"
end
