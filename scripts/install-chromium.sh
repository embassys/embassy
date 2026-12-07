#!/usr/bin/env bash
# Install Playwright's Chromium binary, only invoking apt-based `install-deps`
# when shared libraries are actually missing on Linux. Avoids slow apt-mirror
# stalls on self-hosted base VMs (which pre-install Chromium libraries) and on
# hosted runners that already satisfy Chromium's dynamic libraries.
set -euo pipefail

if [ -n "${CHROMIUM_PATH:-}" ]; then
  exit 0
fi

run_with_retry() {
  local attempts=2
  local attempt=1
  while true; do
    if command -v timeout >/dev/null 2>&1; then
      if timeout 300 "$@"; then
        return 0
      fi
    elif "$@"; then
      return 0
    fi
    if [ "$attempt" -ge "$attempts" ]; then
      return 1
    fi
    echo "Command failed or timed out (attempt $attempt/$attempts), retrying: $*" >&2
    attempt=$((attempt + 1))
    sleep 5
  done
}

run_with_retry pnpm --filter @embassys/card-host exec playwright-core install chromium

if [ "$(uname -s)" = "Linux" ]; then
  chromium_bin="$(pnpm --filter @embassys/card-host exec node -e "import('playwright-core').then(p => console.log(p.chromium.executablePath()))" | tail -n 1)"
  if [ -n "$chromium_bin" ] && [ -x "$chromium_bin" ] && command -v ldd >/dev/null 2>&1; then
    if ldd "$chromium_bin" 2>/dev/null | grep -q 'not found'; then
      echo "Installing missing Chromium system libraries..."
      DEBIAN_FRONTEND=noninteractive run_with_retry pnpm --filter @embassys/card-host exec playwright-core install-deps chromium
    else
      echo "Chromium system libraries already present; skipping install-deps."
    fi
  else
    DEBIAN_FRONTEND=noninteractive run_with_retry pnpm --filter @embassys/card-host exec playwright-core install-deps chromium
  fi
fi
