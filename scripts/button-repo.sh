#!/usr/bin/env bash
# Publishes one commit of this repository as a throwaway public repository, so
# the provider deploy buttons (which read only public repositories) can be
# tested while this repository stays private, then deletes it. See
# docs/testing.md#test-the-deploy-buttons. Needs `gh` signed in with rights to
# create repositories for the owner, and the `delete_repo` scope to delete.
#
#   bash scripts/button-repo.sh publish [--ref <ref>] [--name <name>]
#   bash scripts/button-repo.sh delete <name>
#
# The copy holds the tree at <ref> (default HEAD, committed files only) as one
# commit, without history, docs/, AGENTS.md or CLAUDE.md, and with every link
# to this repository pointed at the copy, so its README's buttons deploy the
# copy. Anything public is copied by GitHub archives within minutes: publish
# only commits whose code may be seen.
set -euo pipefail
cd "$(dirname "$0")/.."

marker='Button test snapshot'

usage() {
  echo "usage: bash scripts/button-repo.sh publish [--ref <ref>] [--name <name>]" >&2
  echo "       bash scripts/button-repo.sh delete <name>" >&2
  exit 2
}

upstream="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
owner="${upstream%%/*}"

publish() {
  local ref='HEAD' name=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --ref) ref="${2:?}"; shift 2 ;;
      --name) name="${2:?}"; shift 2 ;;
      *) usage ;;
    esac
  done
  # A name that says nothing about the project.
  [ -n "$name" ] || name="t-$(openssl rand -hex 4)"
  if [ "$owner/$name" = "$upstream" ]; then
    echo "refusing to publish over $upstream" >&2
    exit 1
  fi
  local sha
  sha="$(git rev-parse --verify "$ref^{commit}")"

  work="$(mktemp -d "${TMPDIR:-/tmp}/embassy-button.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  git archive "$sha" | tar -x -C "$work"
  rm -rf "$work/docs" "$work/AGENTS.md" "$work/CLAUDE.md"

  # Plain and URL-encoded links (the Vercel button encodes its URL).
  local from="github.com/$upstream" to="github.com/$owner/$name"
  local from_enc="github.com%2F$owner%2F${upstream#*/}" to_enc="github.com%2F$owner%2F$name"
  grep -rlF -e "$from" -e "$from_enc" "$work" | while IFS= read -r file; do
    FROM="$from" TO="$to" FROM_ENC="$from_enc" TO_ENC="$to_enc" \
      perl -pi -e 's/\Q$ENV{FROM}\E/$ENV{TO}/g; s/\Q$ENV{FROM_ENC}\E/$ENV{TO_ENC}/g' "$file"
  done

  git -C "$work" init --quiet --initial-branch=main
  git -C "$work" add --all
  git -C "$work" -c user.name="$owner" -c user.email="$owner@users.noreply.github.com" \
    commit --quiet -m "$marker"
  gh repo create "$owner/$name" --public --disable-issues --disable-wiki \
    --source "$work" --remote origin --push >/dev/null
  # Render, the Cloud Shell link and the AWS template build the release branch (D179).
  git -C "$work" push --quiet origin main:release

  echo "Published $(git rev-parse --short "$sha") as https://$to"
  echo "Buttons:"
  grep -oE '\]\(https://[^)]+\)' "$work/README.md" | sed -e 's/^](//' -e 's/)$//' \
    | grep -E 'deploy\.workers\.cloudflare\.com/\?|vercel\.com/new|app\.netlify\.com/start|render\.com/deploy\?|deploy\.cloud\.run\?' \
    | sed 's/^/  /'
  echo "Delete it after the test: bash scripts/button-repo.sh delete $name"
}

delete() {
  [ $# -eq 1 ] || usage
  local name="$1"
  if [ "$owner/$name" = "$upstream" ]; then
    echo "refusing to delete $upstream" >&2
    exit 1
  fi
  # Only a repository this script published: one commit carrying the marker.
  local commits
  commits="$(gh api "repos/$owner/$name/commits?per_page=2" --jq '[.[].commit.message] | join("\n---\n")')"
  if [ "$commits" != "$marker" ]; then
    echo "$owner/$name is not a button test copy (expected one commit \"$marker\"); not deleting." >&2
    exit 1
  fi
  gh repo delete "$owner/$name" --yes
  echo "Deleted $owner/$name"
}

case "${1:-}" in
  publish) shift; publish "$@" ;;
  delete) shift; delete "$@" ;;
  *) usage ;;
esac
