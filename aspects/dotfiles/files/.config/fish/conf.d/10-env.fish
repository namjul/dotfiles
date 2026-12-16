if test -f "$HOME/.local/state/mise-color-theme"
  # Read at fish startup; re-run theme-apply then open a new shell to pick up changes.
  set -gx MISE_COLOR_THEME (command cat "$HOME/.local/state/mise-color-theme")
end

# Synced storage. Only this line names the provider; moving to another sync
# client means changing SYNC_DIR and nothing else.
export SYNC_DIR="$HOME/OpenCloud/Personal"
# Roles inside it, independent of who syncs it.
export DATA_PRIMARY="$SYNC_DIR/data" # authoritative copy; local dirs symlink here
export DATA_BACKUP="$SYNC_DIR/backup" # point-in-time snapshots of DATA_PRIMARY
export NOTES_MEMEX="$HOME/Memex"

# https://specifications.freedesktop.org/basedir-spec/basedir-spec-latest.html
set -q XDG_DATA_HOME; or set -x XDG_DATA_HOME $HOME/.local/share
set -q XDG_CONFIG_HOME; or set -x XDG_CONFIG_HOME $HOME/.config
set -x _ZO_DATA_DIR "$XDG_DATA_HOME/zoxide"

export HOMEBREW_NO_ANALYTICS=1 # https://docs.brew.sh/Analytics
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_AUTO_UPDATE_SECS="86400"

# Make vim the default editor
if command -v nvim &> /dev/null
  export EDITOR=(which nvim)
else if command -v vim &> /dev/null
  export EDITOR=(which vim)
end

# Prefer US English and use UTF-8
export LANG="en_US"
export LC_ALL="en_US.UTF-8"

# Don't clear the screen after quitting a manual page
export MANPAGER="less -X"

# todo.text-cli
export TODOTXT_CFG_FILE="$HOME/.todo.cfg"

# ripgrep
export RIPGREP_CONFIG_PATH="$HOME/.config/ripgrep/.ripgreprc"

# neovide
export NEOVIDE_MULTIGRID="true"

export KUBECONFIG="$HOME/.kube/config"
export GHQ_ROOT="$HOME/code/ghq"

# For ubuntu
export PKG_CONFIG_PATH="/usr/lib/x86_64-linux-gnu/pkgconfig:/usr/share/pkgconfig:$PKG_CONFIG_PATH"

# Fnox
export FNOX_SHELL_OUTPUT=none

export MERCURIAL_USERNAME="$GIT_AUTHOR_NAME $GIT_AUTHOR_EMAIL"
export GIT_HOSTS="gitlab.tools.wienfluss.net|git-dev.rz.babiel.com"
