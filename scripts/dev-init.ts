/**
 * Prepares this checkout for `pnpm dev` (the Cloudflare Worker on a local D1):
 *
 *   pnpm dev:init
 *
 * Copies `.dev.vars.example` to `.dev.vars` when there is none, puts a random
 * 48-character deploy secret into it when `EMBASSY_SECRET` is empty, and
 * applies the D1 migrations to the local database. Safe to run again: an
 * existing `.dev.vars` and secret are kept, and applied migrations are skipped.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const vars = `${root}.dev.vars`;

if (!existsSync(vars)) {
  copyFileSync(`${root}.dev.vars.example`, vars);
  console.log('Created .dev.vars from .dev.vars.example.');
}

const text = readFileSync(vars, 'utf8');
if (/^EMBASSY_SECRET=\s*$/m.test(text)) {
  // 36 random bytes are 48 base64url characters, well past the 32 the server asks for.
  const secret = randomBytes(36).toString('base64url');
  writeFileSync(vars, text.replace(/^EMBASSY_SECRET=\s*$/m, `EMBASSY_SECRET=${secret}`));
  console.log('Generated EMBASSY_SECRET in .dev.vars. You paste it at /app/setup.');
} else if (/^EMBASSY_SECRET=\S/m.test(text)) {
  console.log('Kept the EMBASSY_SECRET already in .dev.vars.');
} else {
  console.warn('.dev.vars has no EMBASSY_SECRET line; add one (see .dev.vars.example).');
}

execFileSync('pnpm', ['--filter', '@embassys/cloudflare', 'migrate:local'], {
  cwd: root,
  stdio: 'inherit',
});
console.log('Local D1 ready. Next: pnpm dev, then open http://localhost:5173/app/setup');
