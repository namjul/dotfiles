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

Inside the `nono` sandbox, `AGENT_BROWSER_SOCKET_DIR` is set to `$HOME/.cache/agent-browser` (shared across sandboxes). Pass `--session <name>` when running in parallel so sessions do not collide on `"default"`, and close the session when done:

```bash
agent-browser --session <name> open <url>
agent-browser --session <name> get text body
agent-browser --session <name> close
```

## Connecting to a running browser

When a CDP `<port>` is provided (from `chrome://inspect/#remote-debugging`), connect with the WebSocket URL `ws://127.0.0.1:<port>/devtools/browser` (HTTP `/json/version` discovery is disabled on that endpoint, so a bare port falls back to a fresh browser) and use `open <url>` + `get text` (not `read <url>`, which skips the browser session). `connect` still prints `launched browser` when attached; verify with `agent-browser tab list` if unsure:

```bash
agent-browser connect ws://127.0.0.1:<port>/devtools/browser
agent-browser open <url>
agent-browser get text body
agent-browser close
```
