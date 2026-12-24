#!/usr/bin/env bash
# Only the assembled distribution is packable. Keep the staging tree outside the workspace.
set -euo pipefail
cd "$(dirname "$0")/.."
out="$(mkdir -p "${1:-packed}" && cd "${1:-packed}" && pwd)"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
node scripts/build-package.ts "$stage"
# npm records file modes in the archive. Match the template locks for generated
# files and copied migrations, regardless of the checkout or build umask.
find "$stage" -type f -exec chmod 600 {} +
(cd "$stage" && npm pack --ignore-scripts --loglevel=error --pack-destination "$out")
