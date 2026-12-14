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

  # Mask decrypted wage plaintexts in the current repo so --allow-cwd cannot read them.
  set -l wage_root (git rev-parse --show-toplevel 2>/dev/null; or echo $PWD)

  # Grant read access to the repository root so a tool started in a subdirectory can still
  # read repo-level files it walks up to, such as AGENTS.md.
  set -l repo_read_args
  if test -n "$wage_root"; and not test "$wage_root" = "$PWD"
    set repo_read_args --read $wage_root
  end

  if test -f "$wage_root/.wage.config"
    for line in (cat "$wage_root/.wage.config")
      set line (string trim -- $line)
      if test -z "$line"; or string match -qr '^(#|[A-Z_]+=)' -- $line
        continue
      end
      if test -f "$wage_root/$line"
        set -a tmpfs_args --ro-bind /dev/null "$wage_root/$line"
      end
    end
  end

  bwrap --dev-bind / / \
        $tmpfs_args \
        --unshare-ipc \
        --unshare-uts \
        --unshare-cgroup-try \
        --die-with-parent \
        -- \
        (mise -C $HOME which nono) run --silent --no-diagnostics --profile $profile --allow-cwd \
        $repo_read_args \
        -- $target_cmd
end
