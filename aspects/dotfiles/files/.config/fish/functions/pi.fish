function pi
  set -l nono_cwd_args --allow-cwd
  if set -q NONO_BYPASS_DIR
    set nono_cwd_args --allow $NONO_BYPASS_DIR --bypass-protection $NONO_BYPASS_DIR
  end

  sandbox (mise -C $HOME which nono) run --silent --no-diagnostics --profile pi $nono_cwd_args -- (mise -C $HOME which pi) $argv
end
