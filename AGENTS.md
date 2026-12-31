
## Repository Overview

This is a personal dotfiles and system management system using **mise** as the task orchestrator and **fig** as a custom Deno-based configuration framework. The repository manages system aspects (shell, nvim, SSH, fonts, etc.)

Key features:
- **Mise-based monorepo**: Each aspect is a self-contained configuration unit with its own `mise.toml`
- **Fig framework**: Custom Deno library for idempotent file management (symlinks, hardlinks, templates)
- **Secrets**: whole files live as `<path>.encrypted` with the gitignored plaintext beside them, managed by `bin/wage` (`encrypt`, `decrypt`, `status`); field extracts (`key.yml`, `gpg.yml`, `secrets/*.yml`) stay sops, reading the age key file in `SOPS_AGE_KEY_FILE`
- **Server provisioning**: Remote server setup via mise tasks in the `server` aspect

## Checkout path

Do not assume this working tree lives at `~/.dotfiles` (or any other fixed home path). Discover it from `path.root` / `git rev-parse --show-toplevel` / `import.meta` / the running script. How the tree got there (clone, mount, symlink) does not matter. `boot.sh` and archinstall may *place* a copy at `~/.dotfiles` as a default destination; that is not a license for the rest of the repo to hardcode that path.

## Aspects
- `aur` — Verify environment and prepare pacman (Arch)
- `backup` — Pull snapshots of local data into `$DATA_BACKUP` (not on install.sh)
- `dotfiles` — Symlink dotfiles from repo into $HOME
- `dropbox` — Official client, update lock, user unit (not on install.sh)
- `espanso` — Optional Wayland compile, setcap, user unit (not on install.sh)
- `fonts` — Install JetBrains Mono font files
- `homebrew` — Update Homebrew packages
- `interception` — Interception Tools key remapping
- `meta` — @fig/ framework global operations and verification
- `nala` — Install and update packages via nala (Ubuntu)
- `nvim` — Neovim configuration
- `server` — Remote VPS provisioning (hobl.at)
- `shell` — Set user shell to fish
- `ssh` — SSH config (copied from the aspect's plaintext) and key material extracted from `key.yml`
- `systemd` — systemd user unit management

## Routing
| Task | Aspect | Read |
|------|--------|------|
| Dotfiles symlinks, $HOME structure | `dotfiles` | aspects/dotfiles/CONTEXT.md |
| Neovim config | `nvim` | aspects/nvim/CONTEXT.md |
| Remote VPS / server services | `server` | aspects/server/CONTEXT.md |
| Draft temporary plans | `/scratch` | Keep in ignored scratch/ or distill durable public direction into the canonical roadmap |


## Making commits

This project uses **Living Systems Commits** - a protocol that treats software as living structure, not mechanical assembly.

### Format

- Start the subject line with a type prefix: `strengthen`, `create`, `dissolve`, `revision`, `simplify`, `refactor`, `chore`, `unfolding`, `repair`
- Optionally scope the prefix (e.g., `refactor(fig):`, `repair(nvim):`); if the changes affect a single aspect, use the aspect name as the scope.


## Mise tasks

Mise tasks that accept arguments MUST declare them with the `usage` field using mise's task argument syntax (https://mise.jdx.dev/tasks/task-arguments.html). Never use bare `$1`/`$2` positional parameters. Arguments are accessed as `${usage_<name>?}` in the run script.

```toml
[tasks.example]
usage = 'arg "<file>" help="File to process"'
run = 'process "${usage_file?}"'
```

## Markdown

When writing Markdown, do not hard-wrap long lines.

## Typescript

Load the `typescript-patterns` skill before writing or reviewing TypeScript.
