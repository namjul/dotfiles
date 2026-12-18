function agy
  set -l profile agy
  if test (count $argv) -ge 2; and contains -- $argv[1] --profile -p
    set profile $argv[2]
    set argv $argv[3..]
  end
  sandbox --profile $profile (command -s agy) --dangerously-skip-permissions $argv
end
