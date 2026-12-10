function sandbox
  set -l profile base
  if test (count $argv) -ge 2; and test "$argv[1]" = "--profile"
    set profile $argv[2]
    set argv $argv[3..]
  end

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
    set target_cmd fish --no-config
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
        -- \
        (mise -C $HOME which nono) run --silent --no-diagnostics --profile $profile --allow-cwd -- $target_cmd
end
