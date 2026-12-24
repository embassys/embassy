#!/usr/bin/env bash
# Install each template in isolation with the candidate archive, without publishing.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export ARCHIVE=$(realpath "${1:?provide an Embassy tarball}")
for host in cloudflare aws vercel netlify docker render; do
  echo "Testing $host"
  cp -R "$root/templates/$host" "$work/$host"
  cd "$work/$host"
  node --input-type=module <<'JS'
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const lock=JSON.parse(readFileSync('package-lock.json'));
const server=lock.packages['node_modules/@embassys/server'];
const archive=process.env.ARCHIVE;
const integrity='sha512-'+createHash('sha512').update(readFileSync(archive)).digest('base64');
if(process.env.VERIFY_RELEASE === 'true' && (server.integrity!==integrity || !archive.endsWith('embassys-server-'+server.version+'.tgz'))) throw Error('Rebuild template locks for the release archive');
server.resolved='file:'+archive;
server.integrity=integrity;
writeFileSync('package-lock.json',JSON.stringify(lock));
JS
  npm ci --ignore-scripts --no-audit --no-fund
  case "$host" in
    cloudflare)
      export WRANGLER_SEND_METRICS=false
      node_modules/.bin/wrangler d1 migrations apply DB --local </dev/null
      node_modules/.bin/wrangler deploy --dry-run --define '__EMBASSY_COPY__:null'
      ;;
    docker|render)
      node --check server.ts
      node --input-type=module -e "import {existsSync} from 'node:fs';import {bundledMigrations} from '@embassys/server/node';if(!existsSync(bundledMigrations()+'/meta/_journal.json'))throw Error('Missing migrations')"
      ;;
    *) VERCEL_ENV=test npm run build ;;
  esac
done
