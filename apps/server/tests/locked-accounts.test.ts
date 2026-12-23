/**
 * Locked accounts (D200): once a person locks their accounts, each one's
 * tokens are locked with its own key, which the server keeps only locked to
 * the person's root and to their assistants' keys. An assistant's call opens
 * the account with the key its token carries; one without a copy is
 * refused until a device of the person's gives it one. The database and the
 * deploy secret together no longer open the tokens.
 */
import { AccessError, Connections, Keyring } from '@embassys/core';
import {
  approvalStatement,
  b64url,
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  lockAccountKey,
  makeSecret,
  openAccountKey,
  rootOf,
  rotationStatement,
  sealTo,
  vouch,
  type Root,
} from '@embassys/keys';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { codeChallenge, ConnectorRegistry, randomToken } from '@embassys/connector-sdk';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { allowReads, BASE, Browser, linkOf, SECRET, setUp } from './helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const MCP = `${BASE}/mcp`;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let ownerId: string;
let root: Root;
/** The access token Google gives next, and the ones its API was called with. */
let issued = 'acct_1';
const used: string[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = request.url.split('?')[0]!;
  if (url === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url === 'https://oauth2.googleapis.com/token')
    return Response.json({
      access_token: issued,
      refresh_token: 'refresh_1',
      expires_in: 3600,
      scope: 'openid email https://www.googleapis.com/auth/calendar.readonly',
    });
  if (url === 'https://oauth2.googleapis.com/revoke') return new Response(null, { status: 200 });
  if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
    return Response.json({ sub: 'g-ada', email: 'ada@gmail.com' });
  // An account connected before Embassys asked to list calendars reads its main one (D242).
  if (new URL(url).pathname.endsWith('/calendarList'))
    return Response.json(
      { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } },
      { status: 403 },
    );
  if (new URL(url).hostname === 'www.googleapis.com') {
    used.push(request.headers.get('authorization') ?? '');
    return Response.json({ items: [] });
  }
  return new Response('unexpected', { status: 599 });
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0 },
  }));
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  const saved = await owner.json('/v1/admin/connectors/google', {
    clientId: '123-abc.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(saved.status).toBe(200);
});
afterAll(() => harness.close());

async function connect() {
  const start = await owner.json('/v1/connections/google/start', {});
  const { authorization_url: url } = (await start.json()) as { authorization_url: string };
  const state = new URL(url).searchParams.get('state')!;
  await owner.request(`/v1/connections/google/callback?state=${state}&code=c`);
  await allowReads(owner);
  const [row] = await harness.storage.system.connections.list(idOf('user', ownerId));
  return row!.id;
}

/**
 * An assistant the owner lets in: its access token. `handed` is the account
 * keys the owner's device sends with the decision, which means the page asked.
 */
async function signIn(
  handed?: { connection_id: string; account_key: string; permission_id?: string }[],
  browser: Browser = owner,
): Promise<string> {
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: MCP,
  });
  const next = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  if (handed) expect(next.href.startsWith(CALLBACK)).toBe(false);
  const back = next.href.startsWith(CALLBACK)
    ? next
    : new URL(
        (
          (await (
            await browser.json('/api/auth/oauth2/consent', {
              accept: true,
              oauth_query: next.search.slice(1),
              ...(handed ? { account_keys: handed } : {}),
            })
          ).json()) as { url: string }
        ).url,
      );
  const response = await app.request(`${BASE}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code')!,
      redirect_uri: CALLBACK,
      client_id: CLIENT,
      code_verifier: verifier,
      resource: MCP,
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

/** The assistant reads the owner's own calendar, or `target`'s: what the call answered. */
async function readCalendar(token: string, target?: string): Promise<string> {
  const response = await app.request(MCP, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'read_calendar',
        arguments: { show_titles: true, ...(target ? { target } : {}) },
      },
    }),
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  return (
    text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .at(-1)
      ?.slice(6) ?? text
  );
}

/** What someone holding the database and the deploy secret, and nothing else, reads. */
async function withDatabaseAndSecret(connectionId: string) {
  const keyring = await Keyring.open({ secret: SECRET, settings: harness.storage.system.settings });
  const connections = new Connections({
    store: harness.storage.system.connections,
    registry: new ConnectorRegistry(),
    vault: keyring.vault,
    publicUrl: BASE,
    fetch: outbound,
  });
  const row = await harness.storage.system.connections.get(idOf('connection', connectionId));
  return connections.accessToken({ ...row!, expiresAt: null });
}

let account: string;
let before: string;
/** Max's permission over the owner's calendar, which a device approved (D202). */
let shared: {
  id: string;
  max: Browser;
  maxId: string;
  maxRoot: Root;
  later: string;
  ownerHandle: string;
};

test('locking needs a secret set up first', async () => {
  account = await connect();
  before = await signIn();
  expect(await withDatabaseAndSecret(account)).toBe('acct_1');
  const refused = await owner.json('/v1/keys/lock', {});
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ reason: 'root_missing' });

  root = await rootOf(await makeSecret());
  const credentialId = await harness.addPasskey(ownerId);
  const device = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
  const set = await owner.json('/v1/keys/root', {
    vouch_public_key: root.vouchPublicKey,
    lock_public_key: root.lock.publicKey,
    device: {
      credential_id: credentialId,
      name: 'Phone',
      public_key: device.publicKey,
      vouch: await vouch(
        root,
        deviceStatement({ userId: ownerId, credentialId, publicKey: device.publicKey }),
      ),
      root_copy: await sealTo(device.publicKey, new Uint8Array(32), 'test'),
    },
  });
  expect(set.status).toBe(201);
});

test('locked, the tokens open for the assistant signed in before, and not with the database and secret', async () => {
  const locked = await owner.json('/v1/keys/lock', {});
  expect(await locked.json()).toEqual({ locked: 1 });
  expect((await (await owner.request('/v1/keys')).json()) as object).toMatchObject({
    root: { lock_public_key: root.lock.publicKey, locked_at: expect.any(String) },
  });
  await expect(withDatabaseAndSecret(account)).rejects.toThrow(AccessError);

  used.length = 0;
  expect(await readCalendar(before)).not.toContain('locked');
  expect(used).toEqual(expect.arrayContaining(['Bearer acct_1']));
  // Locking again changes nothing.
  expect(await (await owner.json('/v1/keys/lock', {})).json()).toEqual({ locked: 0 });
});

test('an assistant signed in since is refused until a device gives it the account', async () => {
  const after = await signIn();
  used.length = 0;
  expect(await readCalendar(after)).toContain('locked');
  expect(used).toEqual([]);

  // The owner's device opens the account's key with the root and locks it to the new assistant.
  const { accounts } = (await (await owner.request('/v1/keys/accounts')).json()) as {
    accounts: { connection_id: string; account_key: string }[];
  };
  expect(accounts.map((a) => a.connection_id)).toEqual([account]);
  const key = await openAccountKey(
    root,
    accounts[0]!.account_key,
    contexts.account(ownerId, account),
  );
  const { agents } = (await (await owner.request('/v1/keys/agents')).json()) as {
    agents: { id: string; public_key: string }[];
  };
  const newest = agents[0]!;
  const given = await owner.json(`/v1/keys/agents/${newest.id}/copies`, {
    copies: [
      {
        connection_id: account,
        account_key: await lockAccountKey(
          newest.public_key,
          key,
          contexts.agent(null, account, newest.id),
        ),
      },
    ],
  });
  expect(await given.json()).toEqual({ added: 1 });
  expect(await readCalendar(after)).not.toContain('locked');
  expect(used).toEqual(expect.arrayContaining(['Bearer acct_1']));

  // Someone else's assistant key, or an account that is not locked, is refused.
  const stranger = await owner.json(`/v1/keys/agents/${newest.id}/copies`, {
    copies: [{ connection_id: idOf('connection', crypto.randomUUID()), account_key: 'x' }],
  });
  expect(stranger.status).toBe(404);
});

test('a sign-in the owner unlocks on the consent page gets the accounts at once (D201)', async () => {
  // Locked, the page asks each time, even for an assistant allowed before,
  // and says the accounts are locked.
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    scope: 'openid',
    state: 's',
    code_challenge: await codeChallenge(randomToken(48)),
    code_challenge_method: 'S256',
    resource: MCP,
  });
  const asked = new URL(
    (await owner.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  expect(asked.href.startsWith(CALLBACK)).toBe(false);
  const asking = await owner.request(`/app/api/consent${asked.search}`);
  expect(await asking.json()).toMatchObject({ locked: true });

  // The device opens the account's key with the root and sends it with the decision.
  const { accounts } = (await (await owner.request('/v1/keys/accounts')).json()) as {
    accounts: { connection_id: string; account_key: string }[];
  };
  const key = await openAccountKey(
    root,
    accounts[0]!.account_key,
    contexts.account(ownerId, account),
  );
  const token = await signIn([{ connection_id: account, account_key: b64url(key) }]);
  used.length = 0;
  expect(await readCalendar(token)).not.toContain('locked');
  expect(used).toEqual(expect.arrayContaining(['Bearer acct_1']));
  // Nothing openable is kept: the hand-off went with the exchange.
  expect(
    (
      (await harness.db.execute('select count(*)::int as n from account_handoffs')) as {
        rows: unknown[];
      }
    ).rows,
  ).toEqual([{ n: 0 }]);

  // An account that is not a locked one of theirs is refused before any code is issued.
  const refused = await owner.json('/api/auth/oauth2/consent', {
    accept: true,
    oauth_query: asked.search.slice(1),
    account_keys: [
      { connection_id: idOf('connection', crypto.randomUUID()), account_key: b64url(key) },
    ],
  });
  expect(refused.status).toBe(404);
  const malformed = await owner.json('/api/auth/oauth2/consent', {
    accept: true,
    oauth_query: asked.search.slice(1),
    account_keys: [{ connection_id: account, account_key: 'short' }],
  });
  expect(malformed.status).toBe(400);
});

test('a refresh locks the new tokens with the same key; connecting again keeps own assistants in', async () => {
  // The access token is about to expire: the next call refreshes it.
  await harness.db.execute(`update connections set expires_at = now() - interval '1 hour'`);
  issued = 'acct_2';
  used.length = 0;
  expect(await readCalendar(before)).not.toContain('locked');
  expect(used).toEqual(expect.arrayContaining(['Bearer acct_2']));
  await expect(withDatabaseAndSecret(account)).rejects.toThrow(AccessError);

  // Connecting the account again gives it a new key, and every own assistant a copy.
  issued = 'acct_3';
  expect(await connect()).toBe(account);
  await expect(withDatabaseAndSecret(account)).rejects.toThrow(AccessError);
  used.length = 0;
  expect(await readCalendar(before)).not.toContain('locked');
  expect(used).toEqual(expect.arrayContaining(['Bearer acct_3']));
});

test("a device's signed approval gives someone else's agents the account, and their passkey their later ones (D202)", async () => {
  // Max, with advanced protection of their own, asks for the owner's calendar.
  const max = new Browser(() => app);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: 'max@example.com', role: 'member' }),
  );
  await max.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: 'Max',
    password: 'member-password-1',
  });
  expect((await max.signIn('max@example.com', 'member-password-1')).status).toBe(200);
  const maxId = ((await (await max.request('/v1/me')).json()) as { id: string }).id;
  const maxRoot = await rootOf(await makeSecret());
  const credentialId = await harness.addPasskey(maxId);
  const device = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
  expect(
    (
      await max.json('/v1/keys/root', {
        vouch_public_key: maxRoot.vouchPublicKey,
        lock_public_key: maxRoot.lock.publicKey,
        device: {
          credential_id: credentialId,
          name: 'Laptop',
          public_key: device.publicKey,
          vouch: await vouch(
            maxRoot,
            deviceStatement({ userId: maxId, credentialId, publicKey: device.publicKey }),
          ),
          root_copy: await sealTo(device.publicKey, new Uint8Array(32), 'test'),
        },
      })
    ).status,
  ).toBe(201);
  expect((await max.json('/v1/keys/lock', {})).status).toBe(200);
  const maxAgent = await signIn(undefined, max);
  const ownerHandle = ((await (await owner.request('/v1/me')).json()) as { handle: string }).handle;
  expect(await readCalendar(maxAgent, ownerHandle)).toContain('waiting');
  const [request] = (await (
    await owner.request('/v1/requests?role=owner&status=pending')
  ).json()) as { id: string }[];

  // The owner's device: the account's key, the holder's keys, and what it signs.
  const keys = (await (await owner.request(`/v1/requests/${request!.id}/keys`)).json()) as {
    accounts: { id: string; connection_id: string; account_key: string }[];
    agents: { id: string; public_key: string }[];
    holder_lock_key: string | null;
    holder_id: string;
    capability: string;
  };
  expect(keys.accounts.map((a) => a.connection_id)).toEqual([account]);
  expect(keys.agents).toHaveLength(1);
  expect(keys).toMatchObject({
    holder_lock_key: maxRoot.lock.publicKey,
    owner_id: ownerId,
    holder_id: maxId,
  });
  const key = await openAccountKey(
    root,
    keys.accounts[0]!.account_key,
    contexts.account(ownerId, account),
  );
  const agent = keys.agents[0]!;
  const statement = approvalStatement({
    permissionId: request!.id,
    ownerId,
    holderId: maxId,
    capability: keys.capability,
    connectionIds: [account],
    agentKeyIds: [agent.id],
    holderLockKey: keys.holder_lock_key,
  });
  const deviceApproval = async (signature: string) => ({
    signature,
    accounts: [
      {
        connection_id: account,
        held_key: await lockAccountKey(
          keys.holder_lock_key!,
          key,
          contexts.held(request!.id, account, maxId),
        ),
        copies: [
          {
            agent_key_id: agent.id,
            account_key: await lockAccountKey(
              agent.public_key,
              key,
              contexts.agent(request!.id, account, agent.id),
            ),
          },
        ],
      },
    ],
  });
  const approve = async (signature: string) =>
    owner.json(`/v1/requests/${request!.id}/approve`, {
      connection_ids: [keys.accounts[0]!.id],
      validity_days: 7,
      guardrails: { before_release: false },
      bindings: { calendars: ['primary'] },
      device_approval: await deviceApproval(signature),
    });

  // Signed by another root: refused, and nothing is approved.
  const stranger = await rootOf(await makeSecret());
  const forged = await approve(await vouch(stranger, statement));
  expect(forged.status).toBe(422);
  expect(await forged.json()).toMatchObject({ reason: 'approval_signature_invalid' });
  expect(
    ((await (await owner.request('/v1/requests?role=owner&status=pending')).json()) as unknown[])
      .length,
  ).toBe(1);

  const approved = await approve(await vouch(root, statement));
  expect(approved.status, await approved.clone().text()).toBe(201);
  used.length = 0;
  expect(await readCalendar(maxAgent, ownerHandle)).not.toContain('locked');
  expect(used.length).toBeGreaterThan(0);

  // Max's next agent: their device opens the held key with their root and hands it on.
  const { held } = (await (await max.request('/v1/keys/held')).json()) as {
    held: { permission_id: string; connection_id: string; held_key: string }[];
  };
  expect(held.map((h) => [h.permission_id, h.connection_id])).toEqual([[request!.id, account]]);
  const passed = await openAccountKey(
    maxRoot,
    held[0]!.held_key,
    contexts.held(request!.id, account, maxId),
  );
  const later = await signIn(
    [{ connection_id: account, account_key: b64url(passed), permission_id: request!.id }],
    max,
  );
  used.length = 0;
  expect(await readCalendar(later, ownerHandle)).not.toContain('locked');
  expect(used.length).toBeGreaterThan(0);
  // The owner's own account under no permission of Max's is not Max's to hand on.
  const refused = await max.json('/api/auth/oauth2/consent', {
    accept: true,
    oauth_query: 'client_id=x',
    account_keys: [{ connection_id: account, account_key: b64url(passed) }],
  });
  expect(refused.status).toBe(404);
  shared = { id: request!.id, max, maxId, maxRoot, later, ownerHandle };
});

/** How many rows of `table` there are for this permission. */
/** Everything a device sends to replace `who`'s root with `next` (D207), as `old` locked it. */
async function replacement(who: Browser, userId: string, old: Root, next: Root) {
  const get = async <T>(path: string) => (await (await who.request(path)).json()) as T;
  const { devices } = await get<{
    devices: { id: string; credential_id: string; public_key: string }[];
  }>('/v1/keys');
  const { accounts } = await get<{ accounts: { connection_id: string; account_key: string }[] }>(
    '/v1/keys/accounts',
  );
  const { held } = await get<{
    held: { permission_id: string; connection_id: string; held_key: string }[];
  }>('/v1/keys/held');
  return {
    vouch_public_key: next.vouchPublicKey,
    lock_public_key: next.lock.publicKey,
    old_vouch: await vouch(
      old,
      rotationStatement({
        userId,
        vouchPublicKey: next.vouchPublicKey,
        lockPublicKey: next.lock.publicKey,
      }),
    ),
    devices: await Promise.all(
      devices.map(async (d) => ({
        id: d.id,
        vouch: await vouch(
          next,
          deviceStatement({ userId, credentialId: d.credential_id, publicKey: d.public_key }),
        ),
        root_copy: await sealTo(d.public_key, new Uint8Array(32), 'test'),
      })),
    ),
    accounts: await Promise.all(
      accounts.map(async (a) => ({
        connection_id: a.connection_id,
        account_key: await lockAccountKey(
          next.lock.publicKey,
          await openAccountKey(old, a.account_key, contexts.account(userId, a.connection_id)),
          contexts.account(userId, a.connection_id),
        ),
      })),
    ),
    held: await Promise.all(
      held.map(async (h) => {
        const place = contexts.held(h.permission_id, h.connection_id, userId);
        return {
          permission_id: h.permission_id,
          connection_id: h.connection_id,
          held_key: await lockAccountKey(
            next.lock.publicKey,
            await openAccountKey(old, h.held_key, place),
            place,
          ),
        };
      }),
    ),
  };
}

test('a new secret replaces the root, with every account locked again to it (D207)', async () => {
  const next = await rootOf(await makeSecret());
  const body = await replacement(owner, ownerId, root, next);
  expect(body.accounts).toHaveLength(1);
  // Only the old root may sign the new one in.
  const stranger = await rootOf(await makeSecret());
  const forged = await owner.json('/v1/keys/root/replace', {
    ...body,
    old_vouch: await vouch(
      stranger,
      rotationStatement({
        userId: ownerId,
        vouchPublicKey: next.vouchPublicKey,
        lockPublicKey: next.lock.publicKey,
      }),
    ),
  });
  expect(forged.status).toBe(422);
  expect(await forged.json()).toMatchObject({ reason: 'vouch_invalid' });
  // Every account must come locked again, or none changes.
  const short = await owner.json('/v1/keys/root/replace', { ...body, accounts: [] });
  expect(short.status).toBe(409);
  expect(await short.json()).toMatchObject({ reason: 'keys_changed' });
  expect(
    ((await (await owner.request('/v1/keys')).json()) as { root: { vouch_public_key: string } })
      .root.vouch_public_key,
  ).toBe(root.vouchPublicKey);

  expect((await owner.json('/v1/keys/root/replace', body)).status).toBe(204);
  expect(
    ((await (await owner.request('/v1/keys')).json()) as { root: { lock_public_key: string } })
      .root,
  ).toMatchObject({ vouch_public_key: next.vouchPublicKey, lock_public_key: next.lock.publicKey });
  const { accounts } = (await (await owner.request('/v1/keys/accounts')).json()) as {
    accounts: { connection_id: string; account_key: string }[];
  };
  const place = contexts.account(ownerId, account);
  await expect(openAccountKey(root, accounts[0]!.account_key, place)).rejects.toThrow();
  expect(await openAccountKey(next, accounts[0]!.account_key, place)).toHaveLength(32);
  // The agents keep their copies.
  used.length = 0;
  expect(await readCalendar(before)).not.toContain('locked');
  expect(used).toEqual([expect.stringMatching(/^Bearer acct_/)]);
  // The old secret no longer signs a root in.
  const third = await rootOf(await makeSecret());
  const stale = await replacement(owner, ownerId, next, third);
  const signedByOld = await vouch(
    root,
    rotationStatement({
      userId: ownerId,
      vouchPublicKey: third.vouchPublicKey,
      lockPublicKey: third.lock.publicKey,
    }),
  );
  const again = await owner.json('/v1/keys/root/replace', { ...stale, old_vouch: signedByOld });
  expect(again.status).toBe(422);
  root = next;

  // Max holds the owner's account under a permission: his new root gets it too (Row H).
  const { max, maxId, maxRoot } = shared;
  const maxNext = await rootOf(await makeSecret());
  const maxBody = await replacement(max, maxId, maxRoot, maxNext);
  expect(maxBody.held).toHaveLength(1);
  expect((await max.json('/v1/keys/root/replace', maxBody)).status).toBe(204);
  const { held } = (await (await max.request('/v1/keys/held')).json()) as {
    held: { permission_id: string; connection_id: string; held_key: string }[];
  };
  expect(
    await openAccountKey(
      maxNext,
      held[0]!.held_key,
      contexts.held(held[0]!.permission_id, held[0]!.connection_id, maxId),
    ),
  ).toHaveLength(32);
  shared = { ...shared, maxRoot: maxNext };
});

async function rowsFor(table: string, permissionId: string) {
  const { rows } = (await harness.db.execute(
    `select count(*)::int as n from ${table} where permission_id = '${permissionId}'`,
  )) as { rows: { n: number }[] };
  return rows[0]!.n;
}

test('ending a permission deletes the keys it gave; disconnecting an agent deletes its keys (D203)', async () => {
  const { id, max, later, ownerHandle } = shared;
  expect(await rowsFor('account_copies', id)).toBe(2);
  expect(await rowsFor('held_account_keys', id)).toBe(1);

  const revoked = await owner.json(`/v1/grants/${id}/revoke`, {});
  expect(revoked.status).toBe(200);
  expect(await rowsFor('account_copies', id)).toBe(0);
  expect(await rowsFor('held_account_keys', id)).toBe(0);
  // What the device signed stays as a record of it.
  expect(await rowsFor('approval_signatures', id)).toBe(1);
  expect(((await (await max.request('/v1/keys/held')).json()) as { held: unknown[] }).held).toEqual(
    [],
  );
  used.length = 0;
  await readCalendar(later, ownerHandle);
  expect(used).toEqual([]);

  // The owner disconnects their agent: its keys and its copies of the account go.
  const ownKeys = async () =>
    ((await (await owner.request('/v1/keys/agents')).json()) as { agents: unknown[] }).agents
      .length;
  expect(await ownKeys()).toBeGreaterThan(0);
  const [credential] = (await (await owner.request('/v1/credentials')).json()) as { id: string }[];
  expect(
    (await owner.request(`/v1/credentials/${credential!.id}`, { method: 'DELETE' })).status,
  ).toBe(204);
  expect(await ownKeys()).toBe(0);
  const { rows } = (await harness.db.execute(
    `select count(*)::int as n from account_copies c join agent_keys k on k.id = c.agent_key_id where k.user_id = '${ownerId}'`,
  )) as { rows: { n: number }[] };
  expect(rows).toEqual([{ n: 0 }]);
  // Max's own agents keep their keys.
  expect(
    ((await (await max.request('/v1/keys/agents')).json()) as { agents: unknown[] }).agents.length,
  ).toBe(2);
});
