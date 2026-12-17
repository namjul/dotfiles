---
name: agent-browser
description: 'Use agent-browser CLI for website automation: navigate, click/fill, scrape, screenshot, test web apps, debug console/network.'
---

# agent-browser

Load current CLI-bundled docs first:

```bash
agent-browser skills get core
```

For complex tasks:

```bash
agent-browser skills get core --full
agent-browser skills list
```

## Sandbox

Inside the `nono` sandbox, `/run/user/$uid` (`$XDG_RUNTIME_DIR`) is read-only. Set `XDG_RUNTIME_DIR` to a writable temp dir (and reuse it across commands in the same session, then run `agent-browser close`):

```bash
rt=$(mktemp -d)
XDG_RUNTIME_DIR="$rt" agent-browser read https://example.com
XDG_RUNTIME_DIR="$rt" agent-browser close
rm -rf "$rt"
```

## Setup

Installed via mise (`npm:agent-browser`). Run once if Chromium is not present:

```bash
agent-browser install
```
