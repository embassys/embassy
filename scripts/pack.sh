#!/usr/bin/env bash
# Builds and packs every public package (each one whose package.json is not
# `private`) into installable tarballs in one folder, `packed/` by default:
# each package's `prepack` builds its `dist/` (scripts/build-package.ts), and
# pnpm writes its `publishConfig.exports` and resolves `workspace:` and
# `catalog:` versions in the packed manifest. Nothing is published.
#
#   bash scripts/pack.sh [folder]
#
# Install them anywhere with plain pnpm, as scripts/pack-check.sh does
# (CONTRIBUTING.md, "Releasing").
set -euo pipefail
cd "$(dirname "$0")/.."

out="$(mkdir -p "${1:-packed}" && cd "${1:-packed}" && pwd)"
rm -f "$out"/embassys-*.tgz

for manifest in apps/*/package.json packages/*/package.json; do
  dir="$(dirname "$manifest")"
  if [ "$(node -p "require('./$manifest').private === true")" = true ]; then continue; fi
  (cd "$dir" && pnpm pack --pack-destination "$out" > /dev/null)
  echo "packed $(node -p "require('./$manifest').name")"
done
