#!/usr/bin/env bash
set -euo pipefail

guard="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/git-guard"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT
repos="${tmp}/repos"
mkdir -p "${repos}" "${tmp}/outside"
ln -s "${tmp}/outside" "${repos}/sym"

deny() {
  if GIT_ROOT="${repos}" SSH_ORIGINAL_COMMAND="$1" "${guard}" >/dev/null 2>&1; then
    echo "FAIL: expected denial for: $1" >&2; exit 1
  fi
}

# 1. Command boundary  2. Path jail  3. No create on clone
deny ""
deny "ls"
deny "git-receive-pack 'a.git'; id"
deny "git-receive-pack '../evil.git'"
deny "git-receive-pack '/abs.git'"
deny "git-receive-pack 'sym/app.git'"
deny "git-upload-pack 'roam/missing.git'"
[[ ! -e "${repos}/roam/missing.git" ]] || { echo "FAIL: clone created repo" >&2; exit 1; }

# 4. Real Git wire-protocol push-to-create (flat + namespaced) & clone
cat > "${tmp}/ssh" <<EOF
#!/usr/bin/env bash
GIT_ROOT="${repos}" SSH_ORIGINAL_COMMAND="\${!#}" exec "${guard}"
EOF
chmod +x "${tmp}/ssh"

git -C "${tmp}" init --initial-branch=main --quiet work
git -C "${tmp}/work" config user.name T && git -C "${tmp}/work" config user.email t@x
git -C "${tmp}/work" commit --allow-empty --quiet -m init
GIT_SSH_COMMAND="${tmp}/ssh" git -C "${tmp}/work" push --quiet git@git.homelab.xyz:app.git main
GIT_SSH_COMMAND="${tmp}/ssh" git -C "${tmp}/work" push --quiet git@git.homelab.xyz:roam/app main
GIT_SSH_COMMAND="${tmp}/ssh" git clone --quiet git@git.homelab.xyz:roam/app.git "${tmp}/clone"
echo "PASS"
