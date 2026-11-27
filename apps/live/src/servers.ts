/**
 * Throwaway servers for the app check (`docs/app-check.md`), kept up while
 * someone works through it in the real apps:
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers up <name>…
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers down <name>…
 *
 * `.env.live.1password` is a maintainer's copy of `.env.live.example` with
 * password-manager references, kept out of git (`docs/live-testing.md`).
 *
 * `up` deploys one Cloudflare Worker and D1 database per name, both
 * `embassy-live-<name>`, sets each up with a test Google account as its admin
 * (the first test account on the first server, the second on the next), saves
 * the test OAuth client, and connects the admin's Google account from the
 * vault's refresh token, as the live run does. Each admin's password is made
 * up for that server and printed once, for signing in during the check; it
 * goes with the server. `down` deletes the Workers and databases.
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { google as googleConnector } from '@embassys/connector-google';
import { Keyring, tokenContext, Vault } from '@embassys/core';
import { smoke } from '@embassys/server/testing';
import type { SettingsStore } from '@embassys/storage';
import { readEnv } from './env.ts';
import { refreshGoogle } from './google.ts';
import { cloudflareTarget, wrangler } from './targets/cloudflare.ts';
import { REPO, run, type Deployment } from './targets/target.ts';

const { positionals } = parseArgs({ allowPositionals: true });
const [command, ...names] = positionals;
const NAME = /^[a-z0-9-]{1,30}$/;
if (!['up', 'down'].includes(command ?? '') || !names.length || !names.every((n) => NAME.test(n)))
  throw new Error('usage: servers up|down <name>… (each becomes embassy-live-<name>)');

const env = readEnv();
const profile = env.cloudflareProfile;
const log = (line: string) => console.log(line);

/** The server's vault, from its deploy secret and the data key it wrapped in its database. */
async function vaultOf(deployment: Deployment, secret: string): Promise<Vault> {
  const settings: SettingsStore = {
    get: async (key) => {
      const rows = await deployment.query(
        `select value from settings where key = '${key.replace(/'/g, "''")}'`,
      );
      return typeof rows[0]?.value === 'string' ? rows[0].value : null;
    },
    create: async () => false,
    swap: async () => false,
    put: async () => {
      throw new Error('read-only');
    },
  };
  return (await Keyring.open({ secret, settings })).vault;
}

if (command === 'down') {
  for (const name of names) {
    await wrangler(['delete', '--name', `embassy-live-${name}`, '--force'], profile).catch(
      (error: Error) => log(`Worker embassy-live-${name}: ${error.message}`),
    );
    await wrangler(['d1', 'delete', `embassy-live-${name}`, '--skip-confirmation'], profile).catch(
      (error: Error) => log(`D1 embassy-live-${name}: ${error.message}`),
    );
    log(`deleted embassy-live-${name}`);
  }
} else {
  const google = env.google;
  if (!google) throw new Error('needs the Google test account (LIVE_GOOGLE_*)');
  const refreshTokens = [google.refreshToken, env.google2?.refreshToken];
  if (names.length > refreshTokens.length)
    throw new Error('two test accounts: two servers at most');
  await run('pnpm', ['--filter', '@embassys/cloudflare', 'build'], { cwd: REPO });
  for (const [index, name] of names.entries()) {
    const refreshToken = refreshTokens[index];
    if (!refreshToken) throw new Error('needs LIVE_GOOGLE_REFRESH_TOKEN_2 for a second server');
    const tokens = await refreshGoogle(google, refreshToken);
    const identity = await googleConnector.auth.identify(
      { accessToken: tokens.accessToken },
      (input, init) => fetch(input, init),
    );
    const email = identity.label;
    const secret = Vault.generateKey() + Vault.generateKey();
    const deployment = await cloudflareTarget(profile).deploy({
      runId: name,
      vars: {},
      secrets: { EMBASSY_SECRET: secret },
      log,
    });
    const password = randomBytes(18).toString('base64url');
    const result = await smoke({
      base: deployment.url,
      signIn: { email, password },
      setup: { secret },
      log: (step) => log(`  ${step}`),
    });
    const saved = await result.request('/v1/admin/connectors/google', {
      clientId: google.clientId,
      clientSecret: google.clientSecret,
    });
    if (saved.status !== 200) throw new Error(`saving the Google client: ${await saved.text()}`);
    const vault = await vaultOf(deployment, secret);
    const key = { ownerId: result.owner.id, connector: 'google', subject: identity.subject };
    await deployment.addConnection({
      ...key,
      label: identity.label,
      scopes: tokens.scopes,
      // Already expired, so the first call refreshes it with the stored refresh token.
      accessToken: await vault.seal('expired-access-token', tokenContext(key, 'access')),
      refreshToken: await vault.seal(refreshToken, tokenContext(key, 'refresh')),
      expiresAt: new Date(Date.now() - 60_000),
    });
    log(`${deployment.url}: ${email} is the admin, password ${password}, Google connected`);
    log(`  Google redirect URI to add to the test OAuth client:`);
    log(`  ${deployment.url}/v1/connections/google/callback`);
  }
}
