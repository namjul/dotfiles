function howto_fill --description 'Replace the command line with an LLM command suggestion'
  set -l query (commandline)
  if test -z "$query"
    return 1
  end

  # fnox is not activated in interactive shells, so howto-suggest has no key;
  # resolve one for this call only instead of exporting it into the shell
  set -l key "$OPENAI_API_KEY"
  test -z "$key"; and command -q fnox; and set key (fnox get OPENAI_API_KEY 2>/dev/null)

  set -l answer (env OPENAI_API_KEY="$key" howto-suggest -- "$query")
  if test $status -ne 0 -o -z "$answer"
    return 1
  end

  commandline -r -- $answer
  commandline -f repaint
end
