function sandbox
  if not set -q SANDBOX_BLOCKED_FOLDERS
    echo sandbox: SANDBOX_BLOCKED_FOLDERS unset >&2
    return 1
  end

  for folder in (string split : $SANDBOX_BLOCKED_FOLDERS)
    if not test -d $folder
      echo sandbox: missing $folder >&2
    end
  end

  set -l target_cmd $argv
  if test (count $argv) -eq 0
    set target_cmd fish
  end

  echo sandbox: masked $SANDBOX_BLOCKED_FOLDERS

  set -l tmpfs_args
  for folder in (string split : $SANDBOX_BLOCKED_FOLDERS)
    set -a tmpfs_args --tmpfs $folder
  end

  # Mask host agent/keyring sockets (Linux Landlock does not mediate AF_UNIX connect).
  set -l uid (id -u)
  for sock_dir in gnupg gcr keyring p11-kit
    if test -d /run/user/$uid/$sock_dir
      set -a tmpfs_args --tmpfs /run/user/$uid/$sock_dir
    end
  end

  bwrap --dev-bind / / \
        --proc /proc \
        $tmpfs_args \
        --unshare-all \
        --share-net \
        --die-with-parent \
        $target_cmd
end
