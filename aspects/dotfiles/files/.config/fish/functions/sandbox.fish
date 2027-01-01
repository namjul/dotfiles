function sandbox
  set -l profile base
  set -l extra_nono_args
  while test (count $argv) -ge 2
    switch $argv[1]
      case --profile -p
        set profile $argv[2]
        set argv $argv[3..]
      case --read -r --allow -a --read-file --allow-file
        set -a extra_nono_args $argv[1] $argv[2]
        set argv $argv[3..]
      case '*'
        break
    end
  end
  if test (count $argv) -ge 1; and test "$argv[1]" = "--"
    set argv $argv[2..]
  end

  set -l target_cmd $argv
  if test (count $argv) -eq 0
    set target_cmd fish --no-config
  end

  set -l nono_args --silent --no-diagnostics --profile $profile --allow-cwd $extra_nono_args

  # Mask decrypted wage plaintexts in the current repo so --allow-cwd cannot read them.
  set -l wage_root (git rev-parse --show-toplevel 2>/dev/null; or echo $PWD)

  # Grant read access to the repository root so a tool started in a subdirectory can still
  # read repo-level files it walks up to, such as AGENTS.md.
  if test -n "$wage_root"; and not test "$wage_root" = "$PWD"
    set -a nono_args --read $wage_root
  end

  # Niri's socket name includes its PID, so it cannot be written statically in base.json.
  if set -q NIRI_SOCKET; and test -S "$NIRI_SOCKET"
    set -a nono_args --allow-unix-socket "$NIRI_SOCKET"
  end

  # nono's filesystem.deny cannot overlap an allowed workdir under Landlock, so mask
  # these directories before nono starts.
  set -l bwrap_binds
  for dir in "$HOME/Memex/area" "$HOME/wienfluss"
    if test -d "$dir"
      set -a bwrap_binds --tmpfs "$dir"
    end
  end

  if test -f "$wage_root/.wage.config"
    for line in (cat "$wage_root/.wage.config")
      set line (string trim -- $line)
      if test -z "$line"; or string match -qr '^(#|[A-Z_]+=)' -- $line
        continue
      end
      if test -f "$wage_root/$line"
        set -a bwrap_binds --ro-bind /dev/null "$wage_root/$line"
      end
    end
  end

  set -l nono_bin (command -s nono)
  if test -z "$nono_bin"; or string match -q '*/mise/shims/*' -- "$nono_bin"
    set nono_bin (mise -C $HOME which nono)
  end
  if test (count $bwrap_binds) -gt 0
    bwrap --dev-bind / / $bwrap_binds --die-with-parent -- $nono_bin run $nono_args -- $target_cmd
  else
    $nono_bin run $nono_args -- $target_cmd
  end
end
