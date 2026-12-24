#!/usr/bin/env bash
# Only the assembled distribution is packable. Keep the staging tree outside the workspace.
set -euo pipefail
cd "$(dirname "$0")/.."
out="$(mkdir -p "${1:-packed}" && cd "${1:-packed}" && pwd)"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
node scripts/build-package.ts "$stage"
(cd "$stage" && npm pack --ignore-scripts --loglevel=error --pack-destination "$out")
