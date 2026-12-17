function reading --description 'Fetch a URL and save a 1:1 reading note in memex via pi'
  if test (count $argv) -lt 1
    echo "Usage: reading <url> [pi args...]" >&2
    return 1
  end

  set -l url $argv[1]
  set -l pi_args $argv[2..-1]
  set -l memex "$NOTES_MEMEX"

  if not test -d $memex
    echo "Memex not found: $memex" >&2
    return 1
  end

  cd $memex; or return 1

  pi -p -a --no-session $pi_args \
    "/skill:agent-browser save $url as a reading note in \$NOTES_MEMEX (read \$NOTES_MEMEX/AGENTS.md first for conventions). Match person.*.*.md format. Resolve author from existing notes in \$NOTES_MEMEX first — they may live as person.<slug>, <slug>, or wikilinks elsewhere; use that slug, not a new person.*.md.

Body: article 1:1 from the link. Prefix fields: title, author, date, source (add status: unread only for reading.* fallback). Path: person.<author-slug>.<article-slug>.md when author is known; else reading.<article-slug>.md. Search \$NOTES_MEMEX for related notes, wikilink matches inline, end with ## Lookup (source URL, existing author note or stub, related backlinks)."
end
