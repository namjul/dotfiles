# Git (homelab)

Hosts bare Git repositories over tailnet SSH at `git@git.homelab.xyz:<name>.git` using the unprivileged `git` user (`group = homelab`, `home = /var/lib/git`) gated unconditionally by OpenSSH `ForceCommand /usr/local/lib/git-guard`.

Repositories live physically at `$XDG_DATA_HOME/git` (`/root/.local/share/git`, `git:homelab` `2750`) so nightly restic backups (`aspects/backup/run.sh`) and disaster recovery (`aspects/backup/RESTORE.md`) cover them without modification, and are exposed at `/var/lib/git` via `var-lib-git.mount`. SSH authorization lives outside `/var/lib/git` at `/etc/ssh/authorized_keys/git` (`root:homelab`, `0640`), enforced by `/etc/ssh/sshd_config.d/git.conf` (`DisableForwarding yes`, `PermitTTY no`, `ForceCommand /usr/local/lib/git-guard`).

**Post-receive deploy:** `git-guard` invokes `git-receive-pack` with `core.hooksPath=/usr/local/lib/git-hooks` so bare repos remain pure Git data without per-repo hook scripts. `/usr/local/lib/git-hooks/post-receive` crosses the `git` -> `root` privilege seam via `/etc/sudoers.d/git-deploy` (`!use_pty, env_reset`, restricted to `push *`) and execs `/usr/local/lib/git-deploy push <repo>`, streaming deploy output synchronously back into `git push`. Only repos opted in via a 1-line systemd unit drop-in at `/root/.config/git/deploy/<repo>` deploy on `refs/heads/main` (updating `$XDG_STATE_HOME/<repo>` and restarting that unit); all other repos and branches are ignored cleanly. Manual deploys use `/usr/local/lib/git-deploy deploy <repo>`, and `[tasks.bootstrap]` runs `/usr/local/lib/git-deploy restore` to populate missing checkouts after a fresh restore. Before giving an autonomous agent container (such as `roam`) push access to a deployed app repo, restrict it to non-`main` branches.

## Creating & syncing repos (push-to-create)

Create a repo locally as usual and push directly — `git-guard` initializes the bare repository (`--initial-branch=main`) on the first `git push`:

```bash
git init
git remote add origin git@git.homelab.xyz:<repo>.git             # flat
# or: git remote add origin git@git.homelab.xyz:<ns>/<repo>.git   # single-level namespace
git push -u origin main
```

Use SCP-style SSH remotes (`git@git.homelab.xyz:<name>.git`, optional `.git` suffix). Do not use `ssh://git@git.homelab.xyz/<name>.git`: OpenSSH passes a leading `/`, which `git-guard` rejects.

## Deploy & operate

```bash
cd aspects/server
mise run converge
mise run git:list          # list repos, HEAD branch, and last commit
mise run aspect:logs ssh   # SSH auth logs (git has no separate daemon)
```

Deleting a repository is intentionally manual over root SSH (`ssh root@$SERVER 'rm -rf /var/lib/git/<name>.git'`).

## Adding keys

- **Human users:** Append a plain `ssh-ed25519 <key> <comment>` line to `aspects/server/aspects/git/authorized_keys` and run `mise run converge`. On your laptop, `git@git.homelab.xyz` uses the default `~/.ssh/id_ed25519` key (from `aspects/ssh/key.yml`), with no `~/.ssh/config` entry needed.
- **Containers (Day-1 setup, e.g. `roam`, `silverbullet`):** Generate an ed25519 keypair inside the container's persistent volume, pin the host key, append the `.pub` line to `aspects/server/aspects/git/authorized_keys`, and run `mise run converge`:

```bash
# Inside the container's persistent home/data dir:
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -N "" -C "<container>-git" -f ~/.ssh/id_ed25519
ssh-keyscan -t ed25519 git.homelab.xyz >> ~/.ssh/known_hosts
cat ~/.ssh/id_ed25519.pub
```

**Scoping note:** Stage 1 grants every key in `authorized_keys` read/write/push-to-create access to all repositories under `/var/lib/git`. Before granting an autonomous agent container (such as `roam`) an SSH key alongside mixed-trust repositories, enable `ExposeAuthInfo yes` in `sshd_git.conf` and match `$SSH_USER_AUTH` inside `git-guard` against per-key scope rules.

Run `aspects/server/aspects/git/git-guard.test.sh` locally after editing `git-guard`.
