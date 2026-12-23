function sandbox
  set -l profile base
  if test (count $argv) -ge 2; and test "$argv[1]" = "--profile"
    set profile $argv[2]
    set argv $argv[3..]
  end

  set -l target_cmd $argv
  if test (count $argv) -eq 0
    set target_cmd fish --no-config
  end

  set -l nono_args --silent --no-diagnostics --profile $profile --allow-cwd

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

  set -l wage_binds
  if test -f "$wage_root/.wage.config"
    for line in (cat "$wage_root/.wage.config")
      set line (string trim -- $line)
      if test -z "$line"; or string match -qr '^(#|[A-Z_]+=)' -- $line
        continue
      end
      if test -f "$wage_root/$line"
        set -a wage_binds --ro-bind /dev/null "$wage_root/$line"
      end
    end
  end

  set -l nono_bin (mise -C $HOME which nono)
  if test (count $wage_binds) -gt 0
    bwrap --dev-bind / / $wage_binds --die-with-parent -- $nono_bin run $nono_args -- $target_cmd
  else
    $nono_bin run $nono_args -- $target_cmd
  end
end
