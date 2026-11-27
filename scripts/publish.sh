#!/usr/bin/env bash
# Publishes every public package (each one in apps/ or packages/ whose
# package.json is not `private`) to GitHub Packages, at the root
# package.json's version: `pnpm publish` runs each package's `prepack`, which
# builds its `dist/` (scripts/build-package.ts), and writes the packed
# manifest as scripts/pack.sh does. Each manifest's `publishConfig.registry`
# names the registry, https://npm.pkg.github.com (D126).
#
#   NODE_AUTH_TOKEN=$(gh auth token) bash scripts/publish.sh            publish
#   NODE_AUTH_TOKEN=$(gh auth token) bash scripts/publish.sh --dry-run  everything but the upload
#
# The token is a GitHub token with the write:packages scope (`gh auth refresh
# -s write:packages` adds it to gh's). It reaches pnpm only through a
# temporary npmrc that names the variable, never its value.
#
# Refuses when the working tree has changes, when HEAD is not on origin/main,
# when a package's version differs from the root's, when the token is missing
# or lacks write:packages, or when a package is already published at this
# version. --dry-run reports each refusal, builds and packs every package
# with `pnpm publish --dry-run`, and exits non-zero when a real run would
# refuse. See CONTRIBUTING.md, "Releasing", and docs/tooling.md.
set -euo pipefail
cd "$(dirname "$0")/.."

dry=''
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

registry='https://npm.pkg.github.com'
version="$(node -p "require('./package.json').version")"
refusals=0
refuse() {
  refusals=$((refusals + 1))
  if [ -n "$dry" ]; then echo "a real run would refuse: $1" >&2; else echo "refusing: $1" >&2; exit 1; fi
}

if [ -n "$(git status --porcelain)" ]; then refuse 'the working tree has changes'; fi

git fetch --quiet origin main
if ! git merge-base --is-ancestor HEAD origin/main; then
  refuse "HEAD ($(git rev-parse --short HEAD)) is not on origin/main"
fi

names=()
for manifest in apps/*/package.json packages/*/package.json; do
  if [ "$(node -p "require('./$manifest').private === true")" = true ]; then continue; fi
  name="$(node -p "require('./$manifest').name")"
  names+=("$name")
  at="$(node -p "require('./$manifest').version")"
  if [ "$at" != "$version" ]; then refuse "$name is $at, the root package.json $version"; fi
  to="$(node -p "require('./$manifest').publishConfig?.registry ?? ''")"
  if [ "$to" != "$registry" ]; then refuse "$name's publishConfig.registry is '$to', not $registry"; fi
done
echo "${#names[@]} public packages at $version"

npmrc_dir="$(mktemp -d "${TMPDIR:-/tmp}/embassys-publish.XXXXXX")"
trap 'rm -rf "$npmrc_dir"' EXIT
# pnpm expands ${NODE_AUTH_TOKEN} when it reads the file; the value is never written.
printf '@embassys:registry=%s\n//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n' "$registry" \
  > "$npmrc_dir/npmrc"
export npm_config_userconfig="$npmrc_dir/npmrc"

if [ -z "${NODE_AUTH_TOKEN:-}" ]; then
  refuse 'NODE_AUTH_TOKEN is not set (NODE_AUTH_TOKEN=$(gh auth token) with write:packages)'
else
  # A classic token lists its scopes in X-OAuth-Scopes; GitHub Packages takes no other kind for npm.
  # The header goes to curl on stdin, so the token is not in its arguments.
  scopes="$(printf 'Authorization: Bearer %s\n' "$NODE_AUTH_TOKEN" \
    | curl -sS -o /dev/null -D - -H @- https://api.github.com/user \
    | tr -d '\r' | sed -n 's/^[Xx]-[Oo][Aa]uth-[Ss]copes: //p')"
  case ", $scopes," in
    *", write:packages,"*) echo 'token has write:packages' ;;
    *) refuse "NODE_AUTH_TOKEN does not have write:packages (its scopes: ${scopes:-none})" ;;
  esac
  # GitHub Packages answers 404 for a package it does not have, and for one
  # the token cannot read; a version it has comes back as the version.
  for name in "${names[@]}"; do
    if found="$(pnpm view "$name@$version" version 2>&1)"; then
      if [ "$found" = "$version" ]; then refuse "$name@$version is already published"; fi
    # Not published yet: a package GitHub Packages does not have (404), or one
    # it has at other versions only (pnpm's "No matching version").
    elif ! grep -qE '404|No matching version|ERR_PNPM_NO_MATCHING_VERSION' <<< "$found"; then
      refuse "could not check $name@$version: $(tail -1 <<< "$found")"
    fi
  done
fi

filters=()
for name in "${names[@]}"; do filters+=(--filter "$name"); done
pnpm publish -r "${filters[@]}" --no-git-checks --access restricted ${dry:+--dry-run}

if [ -n "$dry" ]; then
  if [ "$refusals" -gt 0 ]; then
    echo "dry run: ${#names[@]} packages built and packed; a real run would refuse (see above: $refusals)" >&2
    exit 1
  fi
  echo "dry run: ${#names[@]} packages built and packed; nothing published"
else
  echo "published ${#names[@]} packages at $version to $registry"
fi
