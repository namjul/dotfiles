function pi
  set -l profile pi
  if test (count $argv) -ge 2; and test "$argv[1]" = "--profile"
    set profile $argv[2]
    set argv $argv[3..]
  end
  set -l pi_bin (command -s pi)
  if test -z "$pi_bin"; or string match -q '*/mise/shims/*' -- "$pi_bin"
    set pi_bin (mise -C $HOME which pi)
  end
  sandbox --profile $profile $pi_bin $argv
end
