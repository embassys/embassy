import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { people } from '@embassys/people';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { readEnv } from '../src/env.ts';
import { centralServerNames } from '../src/federation.ts';
import {
  acquireGoogleTokens,
  mintGoogleServiceAccount,
  parseServiceAccount,
  removeSeededDocs,
  removeSeededEvents,
  signServiceAccountJwt,
} from '../src/google.ts';
import {
  makeLiveRunId,
  parseLiveResourceTimestamp,
  reapCloudflareLeftovers,
  reapProviderLeftovers,
} from '../src/janitor.ts';
import { isOrganizationalTenant, microsoftLoginBase, refreshMicrosoft } from '../src/microsoft.ts';
import { wranglerInvocation } from '../src/targets/cloudflare.ts';
import { createTodoistTokenStore, refreshAndPersistTodoist } from '../src/token-store.ts';

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function bodyText(body: RequestInit['body']): string {
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  return '';
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'embassy-live-test-'));
  tempDirs.push(dir);
  return dir;
}

const { privateKey: TEST_RSA_PRIVATE, publicKey: TEST_RSA_PUBLIC } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const TEST_SA_JSON = JSON.stringify({
  client_email: people.kai.email,
  private_key: TEST_RSA_PRIVATE,
  token_uri: 'https://oauth2.googleapis.com/token',
});

describe('Google Workspace Service Account (DWD)', () => {
  it('parses raw JSON and base64-encoded service account keys', () => {
    const fromRaw = parseServiceAccount(TEST_SA_JSON);
    expect(fromRaw.clientEmail).toBe(people.kai.email);
    expect(fromRaw.tokenUri).toBe('https://oauth2.googleapis.com/token');

    const encoded = Buffer.from(TEST_SA_JSON, 'utf8').toString('base64');
    const fromB64 = parseServiceAccount(encoded);
    expect(fromB64.clientEmail).toBe(people.kai.email);
    expect(fromB64.privateKey).toBe(TEST_RSA_PRIVATE);

    expect(() => parseServiceAccount('not-json')).toThrow(/LIVE_GOOGLE_SERVICE_ACCOUNT_JSON/);
  });

  it('signs a valid RS256 RFC 7523 JWT assertion', () => {
    const sa = parseServiceAccount(TEST_SA_JSON);
    const jwt = signServiceAccountJwt(
      sa,
      people.noor.email,
      ['https://www.googleapis.com/auth/calendar.events.readonly'],
      1_700_000_000,
    );
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    expect(headerB64 && payloadB64 && sigB64).toBeTruthy();

    const header = JSON.parse(Buffer.from(headerB64!, 'base64url').toString('utf8')) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(Buffer.from(payloadB64!, 'base64url').toString('utf8')) as {
      iss: string;
      sub: string;
      scope: string;
      aud: string;
      iat: number;
      exp: number;
    };
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toEqual({
      iss: people.kai.email,
      sub: people.noor.email,
      scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    expect(verifier.verify(TEST_RSA_PUBLIC, Buffer.from(sigB64!, 'base64url'))).toBe(true);
  });

  it('exchanges the signed JWT via acquireGoogleTokens', async () => {
    const sa = parseServiceAccount(TEST_SA_JSON);
    let capturedBody = '';
    const stubFetch: typeof fetch = async (_url, init) => {
      capturedBody = bodyText(init?.body);
      return Response.json({
        access_token: 'dwd-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      });
    };

    const minted = await mintGoogleServiceAccount(sa, people.noor.email, { fetch: stubFetch });
    expect(minted.mode).toBe('service-account');
    expect(minted.accessToken).toBe('dwd-access-token');
    expect(capturedBody).toContain(
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer',
    );
    expect(capturedBody).toContain('assertion=');

    const env = readEnv({
      LIVE_GOOGLE_SERVICE_ACCOUNT_JSON: TEST_SA_JSON,
      LIVE_GOOGLE_SUBJECT: people.noor.email,
      LIVE_GOOGLE_SUBJECT_2: people.kai.email,
    });
    expect(env.google?.mode).toBe('service-account');
    expect(env.google2?.mode).toBe('service-account');
    const acquired = await acquireGoogleTokens(env.google!, stubFetch);
    expect(acquired.accessToken).toBe('dwd-access-token');
  });
});

describe('Microsoft M365 / Entra tenant support', () => {
  it('uses tenant-specific authority URLs and classifies organizational tenants', () => {
    expect(microsoftLoginBase()).toBe('https://login.microsoftonline.com/common/oauth2/v2.0');
    expect(microsoftLoginBase('contoso.onmicrosoft.com')).toBe(
      'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0',
    );
    expect(isOrganizationalTenant(undefined)).toBe(false);
    expect(isOrganizationalTenant('common')).toBe(false);
    expect(isOrganizationalTenant('consumers')).toBe(false);
    expect(isOrganizationalTenant('organizations')).toBe(true);
    expect(isOrganizationalTenant('11111111-2222-3333-4444-555555555555')).toBe(true);
  });

  it('posts refresh to the configured tenant and surfaces AADSTS70000 guidance', async () => {
    let seenUrl = '';
    const okFetch: typeof fetch = async (input) => {
      seenUrl = urlOf(input);
      return Response.json({ access_token: 'ms-access', scope: 'Calendars.ReadWrite Mail.Read' });
    };
    const tokens = await refreshMicrosoft(
      { clientId: 'cid', clientSecret: 'csec', tenant: 'contoso.onmicrosoft.com' },
      'ms-refresh',
      okFetch,
    );
    expect(seenUrl).toBe(
      'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token',
    );
    expect(tokens.accessToken).toBe('ms-access');

    const failFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error_description: 'AADSTS70000: service abuse mode' }), {
        status: 400,
      });
    await expect(
      refreshMicrosoft({ clientId: 'cid', clientSecret: 'csec' }, 'ms-refresh', failFetch),
    ).rejects.toThrow(/LIVE_MICROSOFT_TENANT/);
  });

  it('enables send_email by default on organizational tenants and disables on Outlook.com', () => {
    const consumer = readEnv({
      LIVE_MICROSOFT_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
      LIVE_MICROSOFT_CLIENT_SECRET: 'sec',
      LIVE_MICROSOFT_REFRESH_TOKEN: 'ref',
    });
    expect(consumer.microsoft?.send).toBe(false);

    const m365 = readEnv({
      LIVE_MICROSOFT_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
      LIVE_MICROSOFT_CLIENT_SECRET: 'sec',
      LIVE_MICROSOFT_REFRESH_TOKEN: 'ref',
      LIVE_MICROSOFT_TENANT: 'contoso.onmicrosoft.com',
    });
    expect(m365.microsoft?.send).toBe(true);

    const m365OptOut = readEnv({
      LIVE_MICROSOFT_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
      LIVE_MICROSOFT_CLIENT_SECRET: 'sec',
      LIVE_MICROSOFT_REFRESH_TOKEN: 'ref',
      LIVE_MICROSOFT_TENANT: 'contoso.onmicrosoft.com',
      LIVE_MICROSOFT_SEND: '0',
    });
    expect(m365OptOut.microsoft?.send).toBe(false);
  });
});

describe('Pluggable writable Todoist token store', () => {
  it('supports atomic file storage with 0600 permissions, locking, and stale lock recovery', async () => {
    const dir = await makeTempDir();
    const tokenPath = join(dir, 'todoist.json');
    const store = createTodoistTokenStore(
      { backend: 'file', path: tokenPath, seedToken: 'seed-1' },
      { lockRetryMs: 10, lockStaleMs: 10_000, lockTimeoutMs: 5_000 },
    );
    expect(store.writable).toBe(true);
    expect(await store.read()).toBe('seed-1');

    // Verify concurrent refreshes serialize via the lockfile once A holds the lock.
    const order: string[] = [];
    let releaseAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      releaseAStarted = resolve;
    });
    const first = store.withLock(async () => {
      order.push('a-start');
      releaseAStarted();
      await new Promise((r) => setTimeout(r, 30));
      await store.write('rotated-1');
      order.push('a-end');
    });
    await aStarted;
    const second = store.withLock(async () => {
      order.push('b-start');
      const seen = await store.read();
      expect(seen).toBe('rotated-1');
      await store.write('rotated-2');
      order.push('b-end');
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
    expect(await store.read()).toBe('rotated-2');
    const mode = (await stat(tokenPath)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(await readFile(tokenPath, 'utf8')).toContain('rotated-2');

    // Recover from a stale lockfile left by a crashed run.
    const staleStore = createTodoistTokenStore(
      { backend: 'file', path: tokenPath, seedToken: 'seed-1' },
      { lockRetryMs: 10, lockStaleMs: 50, lockTimeoutMs: 5_000 },
    );
    const lockPath = `${tokenPath}.lock`;
    await writeFile(lockPath, 'stale');
    const old = new Date(Date.now() - 10_000);
    await utimes(lockPath, old, old);
    await staleStore.withLock(async () => {
      await staleStore.write('rotated-3');
    });
    expect(await staleStore.read()).toBe('rotated-3');
  });

  it('persists rotated tokens via refreshAndPersistTodoist using the file backend', async () => {
    const dir = await makeTempDir();
    const tokenPath = join(dir, 'todoist-refresh.json');
    const stubFetch: typeof fetch = async () =>
      Response.json({
        access_token: 'td-access',
        refresh_token: 'td-refresh-2',
        expires_in: 3600,
      });

    const store = createTodoistTokenStore(
      { backend: 'file', path: tokenPath, seedToken: 'td-refresh-1' },
      { lockRetryMs: 5 },
    );

    const refreshed = await refreshAndPersistTodoist(
      { clientId: 'td-id', clientSecret: 'td-sec' },
      store,
      stubFetch,
    );
    expect(refreshed.accessToken).toBe('td-access');
    expect(refreshed.refreshToken).toBe('td-refresh-2');
    expect(refreshed.rotated).toBe(true);
    expect(await store.read()).toBe('td-refresh-2');
  });

  it('supports 1password and keychain backends via command runner', async () => {
    const calls: { file: string; args: string[] }[] = [];
    const exec = async (file: string, args: string[]) => {
      calls.push({ file, args });
      return { stdout: 'op-token-1\n', stderr: '' };
    };
    const opStore = createTodoistTokenStore(
      { backend: '1password', item: 'Todoist', vault: 'Embassys Test', field: 'refresh_token' },
      { exec },
    );
    expect(await opStore.read()).toBe('op-token-1');
    await opStore.write('op-token-2');
    expect(calls[0]).toEqual({
      file: 'op',
      args: [
        'item',
        'get',
        'Todoist',
        '--vault',
        'Embassys Test',
        '--fields',
        'refresh_token',
        '--reveal',
      ],
    });
    expect(calls[1]).toEqual({
      file: 'op',
      args: [
        'item',
        'edit',
        'Todoist',
        '--vault',
        'Embassys Test',
        'refresh_token[password]=op-token-2',
      ],
    });
  });

  it('suppresses secret printing on the env backend when noPrintSecrets is true', async () => {
    const logs: string[] = [];
    const store = createTodoistTokenStore(
      { backend: 'env', token: 'old-secret' },
      { noPrintSecrets: true, log: (line) => logs.push(line) },
    );
    await store.write('new-secret-value');
    expect(logs.join('\n')).not.toContain('new-secret-value');
    expect(logs.join('\n')).toContain('LIVE_TODOIST_TOKEN_FILE');
  });
});

describe('Pure env-var Cloudflare auth, Central naming, and readEnv validation', () => {
  it('prefers CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID over legacy profile', () => {
    const env = readEnv({
      CLOUDFLARE_API_TOKEN: 'tok',
      CLOUDFLARE_ACCOUNT_ID: 'acc',
      LIVE_CLOUDFLARE_PROFILE: 'embassy-test',
    });
    expect(env.cloudflareAuth).toEqual({ mode: 'api-token', apiToken: 'tok', accountId: 'acc' });
    const inv = wranglerInvocation(['deploy'], env.cloudflareAuth);
    expect(inv.args).toEqual(['exec', 'wrangler', 'deploy']);
    expect(inv.env.CLOUDFLARE_API_TOKEN).toBe('tok');
    expect(inv.env.CLOUDFLARE_ACCOUNT_ID).toBe('acc');

    const legacy = wranglerInvocation(['deploy'], { mode: 'profile', profile: 'embassy-test' });
    expect(legacy.args).toEqual(['exec', 'wrangler', 'deploy', '--profile', 'embassy-test']);
  });

  it('validates incomplete env var groups', () => {
    expect(() => readEnv({ CLOUDFLARE_API_TOKEN: 'only-token' })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    expect(() => readEnv({ LIVE_GOOGLE_SERVICE_ACCOUNT_JSON: TEST_SA_JSON })).toThrow(
      /LIVE_GOOGLE_SUBJECT/,
    );
    expect(() => readEnv({ LIVE_CENTRAL_NAME_PREFIX: '9-bad' })).toThrow(
      /LIVE_CENTRAL_NAME_PREFIX/,
    );
    expect(() => readEnv({ LIVE_REAP_MAX_AGE_MINUTES: '-5' })).toThrow(/LIVE_REAP_MAX_AGE_MINUTES/);
  });

  it('generates valid Central tenant names for alpha and beta', () => {
    const names = centralServerNames('emb-live', 't8k2m1-a9f3');
    expect(names.alpha).toMatch(/^[a-z](?:[a-z0-9-]{0,29}[a-z0-9])$/);
    expect(names.beta).toMatch(/^[a-z](?:[a-z0-9-]{0,29}[a-z0-9])$/);
    expect(names.alpha).not.toBe(names.beta);
    expect(names.alpha.endsWith('-a')).toBe(true);
    expect(names.beta.endsWith('-b')).toBe(true);
  });
});

describe('Automatic janitor / reaper', () => {
  it('encodes and parses timestamped live run IDs and legacy IDs', () => {
    const when = new Date('2026-12-06T12:00:00Z');
    const runId = makeLiveRunId(when);
    const parsed = parseLiveResourceTimestamp(`embassy-live-${runId}`);
    expect(parsed?.getTime()).toBe(when.getTime());
    expect(parseLiveResourceTimestamp(`embassy-live-${runId}-b`)?.getTime()).toBe(when.getTime());

    // Legacy 8-char ms36 + 4-char rand format.
    const legacyId = `${when.getTime().toString(36)}ab12`;
    expect(parseLiveResourceTimestamp(`embassy-live-${legacyId}`)?.getTime()).toBe(when.getTime());

    // Hand-named servers return null so they rely on API created_at or aren't misparsed.
    expect(parseLiveResourceTimestamp('embassy-live-alpha')).toBeNull();
    expect(parseLiveResourceTimestamp('production-embassy')).toBeNull();
  });

  it('reaps stale Cloudflare Workers and D1 databases while skipping active and non-live resources', async () => {
    const nowMs = Date.parse('2026-12-06T15:00:00Z');
    const staleRunId = makeLiveRunId(new Date(nowMs - 2 * 3600_000));
    const recentRunId = makeLiveRunId(new Date(nowMs - 10 * 60_000));
    const currentRunId = makeLiveRunId(new Date(nowMs - 3 * 3600_000));
    const deletedUrls: string[] = [];

    const stubFetch: typeof fetch = async (input, init) => {
      const url = urlOf(input);
      if (init?.method === 'DELETE') {
        deletedUrls.push(url);
        return Response.json({ success: true, result: {} });
      }
      if (url.endsWith('/workers/scripts')) {
        return Response.json({
          success: true,
          result: [
            { id: `embassy-live-${staleRunId}` },
            { id: `embassy-live-${staleRunId}-b` },
            { id: `embassy-live-${recentRunId}` },
            { id: `embassy-live-${currentRunId}` },
            { id: `embassy-live-${currentRunId}-b` },
            { id: 'unrelated-worker' },
          ],
        });
      }
      if (url.includes('/d1/database')) {
        return Response.json({
          success: true,
          result: [
            { uuid: 'uuid-stale', name: `embassy-live-${staleRunId}` },
            { uuid: 'uuid-recent', name: `embassy-live-${recentRunId}` },
            { uuid: 'uuid-own', name: `embassy-live-${currentRunId}` },
            { uuid: 'uuid-prod', name: 'my-prod-db' },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    };

    const dry = await reapCloudflareLeftovers(
      { mode: 'api-token', apiToken: 'tok', accountId: 'acc' },
      { maxAgeMs: 60 * 60_000, excludeRunId: currentRunId, nowMs, dryRun: true, fetch: stubFetch },
    );
    expect(dry.workersDeleted).toEqual([
      `embassy-live-${staleRunId}`,
      `embassy-live-${staleRunId}-b`,
    ]);
    expect(dry.databasesDeleted).toEqual([`embassy-live-${staleRunId}`]);
    expect(deletedUrls).toEqual([]);

    const actual = await reapCloudflareLeftovers(
      { mode: 'api-token', apiToken: 'tok', accountId: 'acc' },
      { maxAgeMs: 60 * 60_000, excludeRunId: currentRunId, nowMs, fetch: stubFetch },
    );
    expect(actual.workersDeleted).toEqual([
      `embassy-live-${staleRunId}`,
      `embassy-live-${staleRunId}-b`,
    ]);
    expect(actual.databasesDeleted).toEqual([`embassy-live-${staleRunId}`]);
    expect(actual.errors).toEqual([]);
    expect(deletedUrls).toHaveLength(3);
  });

  it('reaps stale Google events, Drive docs, and Outlook events while respecting excludeRunId and age', async () => {
    const nowMs = Date.parse('2026-12-06T15:00:00Z');
    const deleted: string[] = [];

    const stubFetch: typeof fetch = async (input, init) => {
      const url = urlOf(input);
      if (init?.method === 'DELETE') {
        deleted.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.includes('/calendar/v3/calendars/primary/events')) {
        return Response.json({
          items: [
            {
              id: 'ev-stale',
              extendedProperties: {
                private: {
                  embassyLive: '1',
                  embassyRun: 'old-run',
                  embassyCreatedAt: String(nowMs - 2 * 3600_000),
                },
              },
            },
            {
              id: 'ev-active',
              extendedProperties: {
                private: {
                  embassyLive: '1',
                  embassyRun: 'active-run',
                  embassyCreatedAt: String(nowMs - 5 * 60_000),
                },
              },
            },
          ],
        });
      }
      if (url.includes('/drive/v3/files')) {
        return Response.json({
          files: [
            {
              id: 'doc-stale',
              name: 'embassy-live-old-run',
              createdTime: new Date(nowMs - 2 * 3600_000).toISOString(),
            },
            {
              id: 'doc-active',
              name: 'embassy-live-active-run',
              createdTime: new Date(nowMs - 5 * 60_000).toISOString(),
            },
          ],
        });
      }
      if (url.includes('graph.microsoft.com')) {
        return Response.json({
          value: [
            {
              id: 'ms-stale',
              subject: 'Embassy live old-run',
              createdDateTime: new Date(nowMs - 2 * 3600_000).toISOString(),
            },
            {
              id: 'ms-recent',
              subject: 'Embassy live active-run',
              createdDateTime: new Date(nowMs - 5 * 60_000).toISOString(),
            },
          ],
        });
      }
      return new Response('unexpected', { status: 404 });
    };

    expect(
      await removeSeededEvents('g-tok', {
        olderThanMs: 60 * 60_000,
        nowMs,
        dryRun: true,
        fetch: stubFetch,
      }),
    ).toBe(1);
    expect(
      await removeSeededDocs('g-tok', {
        olderThanMs: 60 * 60_000,
        nowMs,
        dryRun: true,
        fetch: stubFetch,
      }),
    ).toBe(1);

    const summary = await reapProviderLeftovers({
      googleAccessTokens: ['g-tok'],
      microsoftAccessToken: 'm-tok',
      olderThanMs: 60 * 60_000,
      excludeRunId: 'active-run',
      nowMs,
      fetch: stubFetch,
    });
    expect(summary).toEqual({
      googleEventsDeleted: 1,
      googleDocsDeleted: 1,
      outlookEventsDeleted: 1,
      errors: [],
    });
    expect(deleted.some((u) => u.endsWith('/ev-stale'))).toBe(true);
    expect(deleted.some((u) => u.endsWith('/doc-stale'))).toBe(true);
    expect(deleted.some((u) => u.endsWith('/ms-stale'))).toBe(true);
  });
});
