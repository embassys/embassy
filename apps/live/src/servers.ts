/**
 * Throwaway servers for the app check (`docs/app-check.md`), kept up while
 * a person or interactive browser agent works through it in `claude.ai` and
 * ChatGPT:
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers up [--all] <name>…
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers down <name>…
 *
 * `up` deploys one Cloudflare Worker and D1 database per name (`embassy-live-<name>`),
 * sets each up with a test Google account as its admin, saves the test OAuth client,
 * and connects the admin's Google account (unless `--no-google`). With `--all` (or
 * individual flags `--with-member`, `--outlook`, `--todoist`, `--custom`,
 * `--federation`, `--seed-events`), it pre-wires every configured provider, second
 * member, custom connector, Central federation registration, and seeded calendar
 * event so interactive browser runs need no third-party login screens.
 */
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { google as googleConnector } from '@embassys/connector-google';
import { microsoft as microsoftConnector } from '@embassys/connector-microsoft';
import { todoist as todoistConnector } from '@embassys/connector-todoist';
import { Keyring, tokenContext, Vault } from '@embassys/core';
import { fetchWithEdgeRetry, smoke, type SmokeResult } from '@embassys/server/testing';
import type { SettingsStore } from '@embassys/storage';
import { customId, ECHO_DOCUMENT, echoFile } from './custom.ts';
import { allowOwnReads } from './harness.ts';
import { readEnv } from './env.ts';
import { centralServerNames } from './federation.ts';
import { acquireGoogleTokens, seedEvents } from './google.ts';
import {
  addEvent as addOutlookEvent,
  MARKER as OUTLOOK_MARKER,
  refreshMicrosoft,
} from './microsoft.ts';
import { cloudflareTarget, wrangler } from './targets/cloudflare.ts';
import { REPO, run, type Deployment } from './targets/target.ts';
import { createTodoistTokenStore, refreshAndPersistTodoist } from './token-store.ts';

const NAME = /^[a-z0-9-]{1,30}$/;
const MEMBER_EMAIL = 'member@example.com';

export interface ServersCommand {
  command: 'up' | 'down';
  names: string[];
  noGoogle: boolean;
  withMember: boolean;
  outlook: boolean;
  todoist: boolean;
  custom: boolean;
  federation: boolean;
  seedEvents: boolean;
}

export function parseServersArgs(argv: string[]): ServersCommand {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      all: { type: 'boolean', default: false },
      'no-google': { type: 'boolean', default: false },
      'with-member': { type: 'boolean', default: false },
      outlook: { type: 'boolean', default: false },
      todoist: { type: 'boolean', default: false },
      custom: { type: 'boolean', default: false },
      federation: { type: 'boolean', default: false },
      'seed-events': { type: 'boolean', default: false },
    },
  });
  const [command, ...names] = positionals;
  if (
    (command !== 'up' && command !== 'down') ||
    !names.length ||
    !names.every((n) => NAME.test(n))
  ) {
    throw new Error(
      'usage: servers up|down [--all|--no-google|--with-member|--outlook|--todoist|--custom|--federation|--seed-events] <name>…',
    );
  }
  const all = Boolean(values.all);
  return {
    command,
    names,
    noGoogle: Boolean(values['no-google']),
    withMember: all || Boolean(values['with-member']),
    outlook: all || Boolean(values.outlook),
    todoist: all || Boolean(values.todoist),
    custom: all || Boolean(values.custom),
    federation: all || Boolean(values.federation),
    seedEvents: all || Boolean(values['seed-events']),
  };
}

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

async function jsonOk<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step}: ${response.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

function tomorrowUtc(hour: number): { start: Date; end: Date } {
  const base = new Date();
  base.setUTCDate(base.getUTCDate() + 1);
  base.setUTCHours(hour, 0, 0, 0);
  return { start: base, end: new Date(base.getTime() + 60 * 60_000) };
}

async function attachOutlook(
  deployment: Deployment,
  secret: string,
  result: SmokeResult,
  microsoftEnv: NonNullable<ReturnType<typeof readEnv>['microsoft']>,
  seed: boolean,
  log: (line: string) => void,
): Promise<void> {
  const saved = await result.request('/v1/admin/connectors/microsoft', {
    clientId: microsoftEnv.clientId,
    clientSecret: microsoftEnv.clientSecret,
    ...(microsoftEnv.tenant ? { tenant: microsoftEnv.tenant } : {}),
  });
  if (saved.status !== 200) throw new Error(`saving Microsoft app: ${await saved.text()}`);
  const tokens = await refreshMicrosoft(
    {
      clientId: microsoftEnv.clientId,
      clientSecret: microsoftEnv.clientSecret,
      ...(microsoftEnv.tenant ? { tenant: microsoftEnv.tenant } : {}),
    },
    microsoftEnv.refreshToken,
  );
  const identity = await microsoftConnector.auth.identify(
    { accessToken: tokens.accessToken },
    (input, init) => fetch(input, init),
  );
  const vault = await vaultOf(deployment, secret);
  const key = { ownerId: result.owner.id, connector: 'microsoft', subject: identity.subject };
  await deployment.addConnection({
    ...key,
    label: identity.label,
    scopes: tokens.scopes,
    accessToken: await vault.seal('expired-access-token', tokenContext(key, 'access')),
    refreshToken: await vault.seal(microsoftEnv.refreshToken, tokenContext(key, 'refresh')),
    expiresAt: new Date(Date.now() - 60_000),
  });
  const ownerSql = result.owner.id.replace(/'/g, "''");
  const [msRow] = await deployment.query(
    `select id from connections where connector = 'microsoft' and owner_id = '${ownerSql}' limit 1`,
  );
  const msConnId = typeof msRow?.id === 'string' ? msRow.id.replace(/'/g, "''") : '';
  if (msConnId) {
    await deployment.query(
      `update permissions set connection_ids = json_insert(connection_ids, '$[#]', '${msConnId}') where owner_id = '${ownerSql}' and holder_id = '${ownerSql}' and status = 'approved' and capability in ('calendar.events', 'email.search')`,
    );
  }
  if (seed) {
    const { start } = tomorrowUtc(10);
    await addOutlookEvent(tokens.accessToken, `${OUTLOOK_MARKER} App check Outlook`, start, 30);
    log(`  seeded Outlook event for tomorrow 10:00 UTC`);
  }
  log(`  Outlook connected (${identity.label})`);
  await allowOwnReads((path, body, method) => result.request(path, body, method));
}

async function attachTodoist(
  deployment: Deployment,
  secret: string,
  result: SmokeResult,
  todoistEnv: NonNullable<ReturnType<typeof readEnv>['todoist']>,
  log: (line: string) => void,
): Promise<void> {
  const store = createTodoistTokenStore(todoistEnv.tokenStore);
  const refreshed = await refreshAndPersistTodoist(
    {
      clientId: todoistEnv.clientId,
      clientSecret: todoistEnv.clientSecret,
    },
    store,
  );
  const saved = await result.request('/v1/admin/connectors/todoist', {
    clientId: todoistEnv.clientId,
    clientSecret: todoistEnv.clientSecret,
  });
  if (saved.status !== 200) throw new Error(`saving Todoist app: ${await saved.text()}`);
  const identity = await todoistConnector.auth.identify(
    { accessToken: refreshed.accessToken },
    (input, init) => fetch(input, init),
  );
  const vault = await vaultOf(deployment, secret);
  const key = { ownerId: result.owner.id, connector: 'todoist', subject: identity.subject };
  await deployment.addConnection({
    ...key,
    label: identity.label,
    scopes: refreshed.scopes,
    accessToken: await vault.seal(refreshed.accessToken, tokenContext(key, 'access')),
    refreshToken: null,
    expiresAt: refreshed.expiresAt ?? new Date(Date.now() + 3600_000),
  });
  log(`  Todoist connected (${identity.label})`);
  await allowOwnReads((path, body, method) => result.request(path, body, method));
}

async function attachCustomEcho(result: SmokeResult, log: (line: string) => void): Promise<void> {
  await jsonOk(
    await result.request('/v1/admin/custom-connectors', { mode: 'on' }),
    'turning custom connectors on',
  );
  const me = await jsonOk<{ handle: string }>(await result.request('/v1/me'), 'reading owner');
  const id = customId(String(me.handle));
  await jsonOk(
    await result.request('/v1/dev/connectors', {
      file: await echoFile(id),
      documents: { echo: { text: ECHO_DOCUMENT } },
    }),
    'publishing Echo custom connector',
  );
  await jsonOk(
    await result.request('/v1/connections/key', {
      connector: id,
      key: `app-check-${randomBytes(8).toString('hex')}`,
    }),
    'connecting Echo custom connector',
  );
  log(`  Custom connector ready (${id}.echo_name)`);
  await allowOwnReads((path, body, method) => result.request(path, body, method));
}

async function main(): Promise<void> {
  const opts = parseServersArgs(process.argv.slice(2));
  const env = readEnv();
  const cfAuth = env.cloudflareAuth;
  if (!cfAuth) {
    throw new Error(
      'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (or legacy LIVE_CLOUDFLARE_PROFILE) first.',
    );
  }
  const log = (line: string) => console.log(line);

  if (opts.command === 'down') {
    for (const name of opts.names) {
      await wrangler(['delete', '--name', `embassy-live-${name}`, '--force'], cfAuth).catch(
        (error: Error) => log(`Worker embassy-live-${name}: ${error.message}`),
      );
      await wrangler(['d1', 'delete', `embassy-live-${name}`, '--skip-confirmation'], cfAuth).catch(
        (error: Error) => log(`D1 embassy-live-${name}: ${error.message}`),
      );
      log(`deleted embassy-live-${name}`);
    }
    return;
  }

  const google = env.google;
  if (!google) throw new Error('needs the Google test account (LIVE_GOOGLE_*)');
  const accounts = [google, env.google2];
  if (opts.names.length > accounts.length)
    throw new Error('two test accounts: two servers at most');

  await run('pnpm', ['--filter', '@embassys/cloudflare', 'build'], { cwd: REPO });
  const runId = randomBytes(4).toString('hex');
  const centralNames = env.central
    ? centralServerNames(env.central.namePrefix, `${opts.names[0]}-${runId}`)
    : undefined;

  for (const [index, name] of opts.names.entries()) {
    const auth = accounts[index];
    if (!auth) {
      throw new Error(
        'needs LIVE_GOOGLE_SUBJECT_2 or LIVE_GOOGLE_REFRESH_TOKEN_2 for a second server',
      );
    }
    const tokens = await acquireGoogleTokens(auth);
    const identity = await googleConnector.auth.identify(
      { accessToken: tokens.accessToken },
      (input, init) => fetch(input, init),
    );
    const email = identity.label;
    const secret = Vault.generateKey() + Vault.generateKey();
    const deployment = await cloudflareTarget(cfAuth).deploy({
      runId: name,
      vars: env.central?.url ? { CENTRAL_URL: env.central.url } : {},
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
      clientId: auth.clientId,
      clientSecret: auth.clientSecret,
    });
    if (saved.status !== 200) throw new Error(`saving the Google client: ${await saved.text()}`);

    const vault = await vaultOf(deployment, secret);
    if (!opts.noGoogle || index > 0) {
      const key = { ownerId: result.owner.id, connector: 'google', subject: identity.subject };
      await deployment.addConnection({
        ...key,
        label: identity.label,
        scopes: tokens.scopes,
        accessToken: await vault.seal(
          auth.mode === 'oauth' ? 'expired-access-token' : tokens.accessToken,
          tokenContext(key, 'access'),
        ),
        refreshToken:
          auth.mode === 'oauth'
            ? await vault.seal(auth.refreshToken, tokenContext(key, 'refresh'))
            : null,
        expiresAt: auth.mode === 'oauth' ? new Date(Date.now() - 60_000) : tokens.expiresAt,
      });
      if (opts.seedEvents) {
        const { start, end } = tomorrowUtc(9 + index);
        await seedEvents(tokens.accessToken, `app-check-${name}`, [
          {
            key: `app-check-${name}`,
            title: index === 0 ? 'App check' : 'App check peer',
            location: 'Room 4B',
            start,
            end,
          },
        ]);
        log(`  seeded Google event for tomorrow ${String(9 + index).padStart(2, '0')}:00 UTC`);
      }
      await allowOwnReads((path, body, method) => result.request(path, body, method));
    }

    const handle = index === 0 ? 'alpha' : 'beta';
    await jsonOk(await result.request('/v1/me', { handle }, 'PATCH'), `setting handle ${handle}`);

    if (opts.federation && env.central && centralNames) {
      const serverName = index === 0 ? centralNames.alpha : centralNames.beta;
      await jsonOk(
        await result.request('/v1/admin/federation', {
          name: serverName,
          apiKey: env.central.apiKey,
        }),
        `registering ${serverName} with Central`,
      );
      await jsonOk(
        await result.request('/v1/admin/federation/public/on', {}),
        `making ${serverName} public`,
      );
      log(`  Central federation: ${handle}@${serverName} (Public on)`);
    }

    if (index === 0) {
      if (opts.outlook && env.microsoft) {
        await attachOutlook(deployment, secret, result, env.microsoft, opts.seedEvents, log);
      }
      if (opts.todoist && env.todoist) {
        await attachTodoist(deployment, secret, result, env.todoist, log);
      }
      if (opts.custom) {
        await attachCustomEcho(result, log);
      }
      if (opts.withMember && env.google2) {
        const invite = await jsonOk<{ link?: { url: string } }>(
          await result.request('/v1/admin/invites', { email: MEMBER_EMAIL, role: 'member' }),
          'inviting member',
        );
        if (!invite.link) throw new Error('no invite link returned');
        const memberPassword = randomBytes(18).toString('base64url');
        await jsonOk(
          await fetchWithEdgeRetry(`${deployment.url}/v1/invites/accept`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: deployment.url },
            body: JSON.stringify({
              token: invite.link.url.split('/').at(-1),
              name: 'Member',
              password: memberPassword,
            }),
          }),
          'accepting member invite',
        );
        const member = await smoke({
          base: deployment.url,
          signIn: { email: MEMBER_EMAIL, password: memberPassword },
          log: (step) => log(`  member: ${step}`),
        });
        const memberTokens = await acquireGoogleTokens(env.google2);
        const memberIdentity = await googleConnector.auth.identify(
          { accessToken: memberTokens.accessToken },
          (input, init) => fetch(input, init),
        );
        const memberKey = {
          ownerId: member.owner.id,
          connector: 'google',
          subject: memberIdentity.subject,
        };
        await deployment.addConnection({
          ...memberKey,
          label: memberIdentity.label,
          scopes: memberTokens.scopes,
          accessToken: await vault.seal(
            env.google2.mode === 'oauth' ? 'expired-access-token' : memberTokens.accessToken,
            tokenContext(memberKey, 'access'),
          ),
          refreshToken:
            env.google2.mode === 'oauth'
              ? await vault.seal(env.google2.refreshToken, tokenContext(memberKey, 'refresh'))
              : null,
          expiresAt:
            env.google2.mode === 'oauth' ? new Date(Date.now() - 60_000) : memberTokens.expiresAt,
        });
        if (opts.seedEvents) {
          const { start, end } = tomorrowUtc(11);
          await seedEvents(memberTokens.accessToken, `app-check-member-${name}`, [
            {
              key: `app-check-member-${name}`,
              title: 'App check member event',
              location: 'Building 2',
              start,
              end,
            },
          ]);
        }
        log(
          `  member ready: ${MEMBER_EMAIL}, password ${memberPassword}, Google connected (${memberIdentity.label})`,
        );
      }
    }

    log(
      `${deployment.url}: ${email} is the admin (handle ${handle}), password ${password}, Google ${opts.noGoogle && index === 0 ? 'NOT connected' : 'connected'}`,
    );
    log(`  MCP URL: ${deployment.url}/mcp`);
    log(`  Google redirect URI (if testing interactive Google OAuth):`);
    log(`  ${deployment.url}/v1/connections/google/callback`);
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(realpathSync(entrypoint)).href) {
  await main();
}
