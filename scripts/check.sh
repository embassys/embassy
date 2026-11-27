#!/usr/bin/env bash
# Runs every check a change must pass: install from the lockfile, format,
# lint and types, tests, the Cloudflare, Vercel, Netlify, Node (Docker) and
# AWS builds, the example host's build, the public packages packed and used
# from a project outside the workspace, and the AWS ECS CDK app
# (deploy/aws-ecs, its own install): its lint, tests and synthesis. Exits
# non-zero on the first failure.
#
#   bash scripts/check.sh                      every change
#   bash scripts/check.sh --live[=targets]     then the on-demand end-to-end run
#                                              (docs/live-testing.md; default target: local)
set -euo pipefail
cd "$(dirname "$0")/.."

live=''
for arg in "$@"; do
  case "$arg" in
    --live) live='local' ;;
    --live=*) live="${arg#--live=}" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n== %s\n' "$1"; }

step 'install'
pnpm install --frozen-lockfile

step 'browser'
# The card tests render cards in Chromium. Set CHROMIUM_PATH to use one already installed.
if [ -n "${CHROMIUM_PATH:-}" ]; then
  echo "using $CHROMIUM_PATH"
else
  pnpm --filter @embassys/card-host exec playwright-core install chromium
fi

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

step 'node build'
pnpm --filter @embassys/node build
# The server in the Docker image must start in plain Node and, with no settings,
# answer with the setting to fix. (The image itself is not built here.)
env -u EMBASSY_SECRET -u DATABASE_URL -u POSTGRES_URL -u NETLIFY_DB_URL PORT=38765 \
  node adapters/node/dist/server.mjs > /dev/null 2>&1 &
server=$!
trap 'kill "$server" 2> /dev/null || true' EXIT
node -e "
for (let i = 0; i < 100; i += 1) {
  try {
    const text = await (await fetch('http://127.0.0.1:38765/')).text();
    if (!text.includes('This server cannot start')) throw new Error(text);
    process.exit(0);
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
throw new Error('the Node server did not answer');
"
kill "$server"
trap - EXIT

step 'aws build'
pnpm --filter @embassys/aws build
# The bundle the Lambda Web Function runs must start in plain Node, listen
# where AWS_LAMBDA_HTTP_ENDPOINT says and, without a database, say which settings to add.
env -u DATABASE_HOST -u DATABASE_REGION -u AWS_REGION EMBASSY_SECRET=check-secret-0123456789abcdef0123456789 \
  AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:38766 \
  node adapters/aws/dist/index.js > /dev/null 2>&1 &
server=$!
trap 'kill "$server" 2> /dev/null || true' EXIT
node -e "
for (let i = 0; i < 100; i += 1) {
  try {
    const text = await (await fetch('http://127.0.0.1:38766/')).text();
    if (!text.includes('This server cannot start') || !text.includes('DATABASE_HOST')) throw new Error(text);
    process.exit(0);
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
throw new Error('the AWS bundle did not answer');
"
kill "$server"
trap - EXIT

step 'example host build'
pnpm --filter @embassys/example-custom-host build
# The example host of one's own (examples/custom-host) must start in plain Node
# and, with no settings, answer with the setting to fix, as the Docker image's does.
env -u EMBASSY_SECRET -u DATABASE_URL -u POSTGRES_URL -u NETLIFY_DB_URL PORT=38767 \
  node examples/custom-host/dist/server.mjs > /dev/null 2>&1 &
server=$!
trap 'kill "$server" 2> /dev/null || true' EXIT
node -e "
for (let i = 0; i < 100; i += 1) {
  try {
    const text = await (await fetch('http://127.0.0.1:38767/')).text();
    if (!text.includes('This server cannot start')) throw new Error(text);
    process.exit(0);
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
throw new Error('the example host did not answer');
"
kill "$server"
trap - EXIT

step 'packages outside the workspace'
# Packs every public package (scripts/pack.sh) and installs the tarballs in a
# throwaway project in the system's temporary folder, with plain pnpm: every
# entry imports in Node, the declarations type-check, a deployment's own web
# app builds with buildWebApp, and createEmbassy serves it (no port).
node scripts/pack-check.ts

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

if [ -n "$live" ]; then
  step "live end-to-end run ($live)"
  pnpm --filter @embassys/live live --target "$live"
fi

printf '\nAll checks passed.\n'
