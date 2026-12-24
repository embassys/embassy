#!/usr/bin/env bash
# Check the archive before publication and safely resume after a partial run.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
archive="$PWD/packed/embassys-server-$version.tgz"
case "${1:-}" in
  dev)
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9]+\.[a-f0-9]{40}$ ]]
    registry=https://npm.pkg.github.com
    flags=(--access restricted --tag dev)
    ;;
  stable)
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$GITHUB_REF" == "refs/tags/v$version" ]]
    registry=https://registry.npmjs.org
    flags=(--access public --tag latest --provenance)
    ;;
  *) echo 'Use dev or stable' >&2; exit 2 ;;
esac
integrity=sha512-$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)
# npm must run outside the pnpm-only workspace.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
if [[ "$1" == dev ]]; then
  export NPM_CONFIG_USERCONFIG="$work/auth.npmrc"
  echo '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' > "$NPM_CONFIG_USERCONFIG"
fi
if current=$(npm view --registry="$registry" "@embassys/server@$version" dist.integrity); then
  [[ "$current" == "$integrity" ]] || { echo 'Version exists with different contents'; exit 1; }
else
  if [[ "$1" == dev ]]; then
    # Keep late retries from replacing a newer dev tag.
    prior=$(npm view --registry="$registry" @embassys/server dist-tags.dev)
    if [[ "$prior" =~ -dev\.([0-9]+)\. ]] && (( BASH_REMATCH[1] > RUN )); then
      flags=(--access restricted --tag history)
    fi
  fi
  npm publish "$archive" --registry="$registry" "${flags[@]}" --ignore-scripts
fi
for delay in 0 3 6 12 24; do
  sleep "$delay"
  if [[ $(npm view --prefer-online --registry="$registry" "@embassys/server@$version" dist.integrity) == "$integrity" ]]; then
    exit 0
  fi
done
echo "Cannot verify the published archive" >&2
exit 1
