function pi
  set -l profile pi
  if test (count $argv) -ge 2; and contains -- $argv[1] --profile -p
    set profile $argv[2]
    set argv $argv[3..]
  end
  sandbox --profile $profile (mise -C $HOME which pi) $argv
end
