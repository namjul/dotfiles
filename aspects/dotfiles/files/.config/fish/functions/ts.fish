function ts --description 'Attach or switch to a tmux session (default: current directory)'
  set -l name (path basename "$PWD")
  if set -q argv[1]
    set name $argv[1]
  end
  set name (string replace -ra '[.:]' '_' -- "$name")

  if set -q TMUX
    tmux has-session -t "=$name" 2>/dev/null; or tmux new-session -d -s "$name"
    tmux switch-client -t "=$name"
  else
    tmux new-session -A -s "$name"
  end
end
