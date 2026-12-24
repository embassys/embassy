#!/usr/bin/env bash
# Runs the repository checks. Exits non-zero on the first failure.
#
#   bash scripts/check.sh                      full check: fast + all adapter builds + pack + aws-ecs
#   bash scripts/check.sh --fast               daily dev: privacy, export, whitespace, vp check, vp test
#   bash scripts/check.sh --builds             adapter builds, example host, pack-check, and aws-ecs CDK synth
#   bash scripts/check.sh --e2e[=targets]      also run pnpm e2e for comma-separated targets (default: node)
#   bash scripts/check.sh --live[=targets]     also run the autonomous live suite (default: local)
set -euo pipefail
cd "$(dirname "$0")/.."

mode='full'
e2e=''
live=''
for arg in "$@"; do
  case "$arg" in
    --fast) mode='fast' ;;
    --builds) mode='builds' ;;
    --full) mode='full' ;;
    --e2e) e2e='node' ;;
    --e2e=*) e2e="${arg#--e2e=}" ;;
    --live) live='local' ;;
    --live=*) live="${arg#--live=}" ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n== %s\n' "$1"; }

step 'install'
pnpm install --frozen-lockfile

if [ "$mode" != 'builds' ] || [ -n "$e2e" ] || [ -n "$live" ]; then
  step 'browser'
  # The card, web app and E2E tests render in Chromium. Set CHROMIUM_PATH to use one already installed.
  if [ -n "${CHROMIUM_PATH:-}" ]; then
    echo "using $CHROMIUM_PATH"
  else
    pnpm --filter @embassys/card-host exec playwright-core install chromium
  fi
fi

if [ "$mode" != 'builds' ]; then
  step 'privacy'
  bash scripts/privacy-check.sh

  # What the published copy would get (D253): only in the private repository,
  # which has the export; the published copy has neither the script nor its list.
  if [ -f scripts/export-public.ts ]; then
    step 'public export'
    node scripts/export-public.ts check
  fi

  step 'whitespace'
  git diff --check HEAD --

  step 'format, lint, types'
  pnpm exec vp check

  step 'tests'
  pnpm exec vp test
fi

if [ "$mode" != 'fast' ]; then
  step 'cloudflare build'
  pnpm --filter @embassys/cloudflare build
  # What the deploy button's `pnpm run deploy` uploads, without uploading it.
  pnpm --filter @embassys/cloudflare exec wrangler deploy --config dist/embassy/wrangler.json --dry-run

  step 'vercel build'
  pnpm --filter @embassys/vercel build
  # The function Vercel runs must load in plain Node, before any setting is read.
  node -e "await import('./.vercel/output/functions/index.func/index.mjs')"

  step 'netlify build'
  pnpm --filter @embassys/netlify build
  # The function Netlify runs must load in plain Node, before any setting is read.
  node -e "await import('./adapters/netlify/dist/functions/embassy/embassy.mjs')"

  # Starts a Node bundle, polls until it answers, asserts every expected substring, and stops it.
  check_starts() {
    local label="$1" port="$2" expected="$3"
    shift 3
    "$@" > /dev/null 2>&1 &
    local server=$!
    trap 'kill "$server" 2> /dev/null || true' EXIT
    PORT_CHECK="$port" EXPECTED_CHECK="$expected" LABEL_CHECK="$label" node -e "
const expected = process.env.EXPECTED_CHECK.split('|');
for (let i = 0; i < 100; i += 1) {
  try {
    const text = await (await fetch('http://127.0.0.1:' + process.env.PORT_CHECK + '/')).text();
    for (const part of expected) if (!text.includes(part)) throw new Error(text);
    process.exit(0);
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
throw new Error(process.env.LABEL_CHECK + ' did not answer');
"
    kill "$server"
    trap - EXIT
  }

  step 'node build'
  pnpm --filter @embassys/node build
  # The server in the Docker image must start in plain Node and, with no settings,
  # answer with the setting to fix. (The image itself is not built here.)
  check_starts 'the Node server' 38765 'This server cannot start' \
    env -u EMBASSY_SECRET -u DATABASE_URL -u POSTGRES_URL -u NETLIFY_DB_URL PORT=38765 \
    node adapters/node/dist/server.mjs

  step 'aws build'
  pnpm --filter @embassys/aws build
  # The bundle the Lambda Web Function runs must start in plain Node, listen
  # where AWS_LAMBDA_HTTP_ENDPOINT says and, without a database, say which settings to add.
  check_starts 'the AWS bundle' 38766 'This server cannot start|DATABASE_HOST' \
    env -u DATABASE_HOST -u DATABASE_REGION -u AWS_REGION EMBASSY_SECRET=check-secret-0123456789abcdef0123456789 \
    AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:38766 \
    node adapters/aws/dist/index.js

  step 'example host build'
  pnpm --filter @embassys/example-custom-host build
  # The example host of one's own (examples/custom-host) must start in plain Node
  # and, with no settings, answer with the setting to fix, as the Docker image's does.
  check_starts 'the example host' 38767 'This server cannot start' \
    env -u EMBASSY_SECRET -u DATABASE_URL -u POSTGRES_URL -u NETLIFY_DB_URL PORT=38767 \
    node examples/custom-host/dist/server.mjs

  step 'packages outside the workspace'
  # Packs every public package (scripts/pack.sh) and installs the tarballs in a
  # throwaway project in the system's temporary folder, with plain pnpm: every
  # entry imports in Node, the declarations type-check, a deployment's own web
  # app builds with buildWebApp, and createEmbassy serves it (no port).
  (
    archives=$(mktemp -d)
    trap 'rm -rf "$archives"' EXIT
    # File modes enter the tarball and its integrity in all six template locks.
    (umask 022; bash scripts/pack.sh "$archives/standard")
    (umask 077; bash scripts/pack.sh "$archives/restricted")
    cmp "$archives/standard/"*.tgz "$archives/restricted/"*.tgz || {
      echo 'The server archive changed with the build umask' >&2
      exit 1
    }
    node scripts/pack-check.ts --archive "$archives/standard/"*.tgz
  )

  step 'aws-ecs'
  # Outside the workspace, so installing the server never installs the AWS CDK:
  # its own install from its own lockfile, then its lint, types and tests.
  pnpm --dir deploy/aws-ecs install --frozen-lockfile
  pnpm --dir deploy/aws-ecs run check
  # The CDK app's stacks from the example configuration, and with every option
  # on (tests/full.config.json), with no AWS credentials or account lookups:
  # synthesis only, failing on CloudFormation's own checks (docs/deploy-aws-ecs.md).
  pnpm --dir deploy/aws-ecs run synth:offline
  for stack in embassy-registry embassy-certificate embassy; do
    test -s "deploy/aws-ecs/cdk.out/$stack.template.json"
  done
  pnpm --dir deploy/aws-ecs run synth:offline:full
  for stack in embassy-registry embassy-certificate embassy embassy-baseline embassy-budget; do
    test -s "deploy/aws-ecs/cdk.out.full/$stack.template.json"
  done

  step 'dependency audit'
  pnpm audit --audit-level high
  pnpm --dir deploy/aws-ecs audit --audit-level high

  # Standalone npm projects have their own locks outside the pnpm workspace.
  for template in templates/*/; do
    step "dependency audit ($template)"
    (cd "$template" && npm audit --package-lock-only --ignore-scripts --audit-level=high)
  done
fi

if [ -n "$e2e" ]; then
  IFS=',' read -r -a e2e_targets <<< "$e2e"
  for target in "${e2e_targets[@]}"; do
    step "hermetic end-to-end suite ($target)"
    pnpm e2e --target "$target"
  done
fi

if [ -n "$live" ]; then
  step "live end-to-end run ($live)"
  pnpm e2e:live --target "$live"
fi

printf '\nAll checks passed.\n'
