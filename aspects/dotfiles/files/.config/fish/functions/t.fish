function t --description 'Run project .tmux script or attach/create a tmux session'
  set -l overrides

  if test -S "$SSH_AUTH_SOCK"; and not test -L "$SSH_AUTH_SOCK"
    ln -sf "$SSH_AUTH_SOCK" "$HOME/.ssh/ssh_auth_sock"
    set -a overrides SSH_AUTH_SOCK="$HOME/.ssh/ssh_auth_sock"
    command tmux set-environment -g SSH_AUTH_SOCK "$HOME/.ssh/ssh_auth_sock" 2>/dev/null
  end

  if test (count $argv) -gt 0
    env $overrides tmux $argv
    return
  end

  if test -x .tmux
    set -l digest (openssl dgst -sha512 .tmux | string replace -r '^.*= ' '')
    set -l store "$HOME/.local/state/tmux/trusted"
    if not test -f "$store"; or not string match -q -- "*$digest*" (cat "$store")
      cat .tmux
      if read -l -n 1 -P 'Trust (and run) this .tmux file? [t/N] ' reply; and string match -qr '^[Tt]$' -- "$reply"
        mkdir -p (path dirname $store)
        printf '%s  %s/.tmux\n' "$digest" "$PWD" >> $store
        env $overrides ./.tmux
        return
      end
      return
    end
    env $overrides ./.tmux
    return
  end

  set -l name (basename "$PWD" | string replace -ra '[.:]' '_')
  if set -q TMUX
    if not tmux has-session -t "=$name" 2>/dev/null
      env $overrides tmux new-session -d -s "$name"
    end
    env $overrides tmux switch-client -t "=$name"
  else
    env $overrides tmux new -A -s "$name"
  end
end
