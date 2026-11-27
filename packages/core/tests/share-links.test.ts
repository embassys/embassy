import { ConnectorRegistry, defineCapability, defineConnector } from '@embassys/connector-sdk';
import { idOf } from '@embassys/storage';
import type { Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  Access,
  Connections,
  LINK_MAX_ACTIVE,
  Permissions,
  ShareLinks,
  Vault,
  hashLinkToken,
  looksLikeLinkToken,
  type NewLink,
  type People,
} from '../src/index.ts';

const records = z.object({
  items: z.array(z.object({ id: z.string(), at: z.string() })),
  next: z.string().nullable(),
});

/** What the provider was asked, as `subject:input`. */
let asked: string[] = [];

const range = defineCapability<
  { id: string },
  z.ZodObject<{
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    page_size: z.ZodDefault<z.ZodNumber>;
    cursor: z.ZodOptional<z.ZodString>;
  }>,
  typeof records
>({
  id: 'test.range',
  toolName: 'test_range',
  kind: 'calendar',
  effect: 'read',
  title: 'Range',
  description: 'Reads a range',
  input: z.object({
    from: z.string().optional(),
    to: z.string().optional(),
    page_size: z.number().default(25),
    cursor: z.string().optional(),
  }),
  output: records,
  list: {
    records: 'items',
    orderBy: 'at',
    cursor: { input: 'cursor', output: 'next' },
    pageSize: 'page_size',
  },
  approval: {
    rule: { match: 'window', from: 'from', to: 'to', maxDays: 30 },
    asks: 'wants to see your events',
    purpose: 'See your events',
  },
  run: async (context, input) => {
    asked.push(`${context.account.subject}:${input.from}..${input.to}:${input.cursor ?? ''}`);
    return { items: [{ id: `${input.from}`, at: input.from! }], next: input.cursor ? null : 'p2' };
  },
});

const search = defineCapability<
  { id: string },
  z.ZodObject<{ query: z.ZodString; cursor: z.ZodOptional<z.ZodString> }>,
  typeof records
>({
  id: 'test.search',
  toolName: 'test_search',
  kind: 'calendar',
  effect: 'read',
  title: 'Search',
  description: 'Searches',
  input: z.object({ query: z.string().trim(), cursor: z.string().optional() }),
  output: records,
  list: { records: 'items', orderBy: 'at', cursor: { input: 'cursor', output: 'next' } },
  approval: {
    rule: { match: 'exact', ignore: ['cursor'] },
    asks: 'wants to search',
    purpose: 'Search',
  },
  run: async (context, input) => {
    asked.push(`${context.account.subject}:${input.query}`);
    return { items: [{ id: input.query, at: '2026-10-17T00:00:00Z' }], next: null };
  },
});

const send = defineCapability<
  { id: string },
  z.ZodObject<{ to: z.ZodString }>,
  z.ZodObject<{ sent: z.ZodString }>
>({
  id: 'test.send',
  toolName: 'test_send',
  kind: 'calendar',
  effect: 'write',
  title: 'Send',
  description: 'Sends',
  input: z.object({ to: z.string() }),
  output: z.object({ sent: z.string() }),
  approval: { rule: { match: 'recipients', to: 'to' }, asks: 'wants to send', purpose: 'Send' },
  run: async (_context, input) => ({ sent: input.to }),
});

const where = defineCapability<
  { id: string },
  z.ZodObject<Record<string, never>>,
  z.ZodObject<{ at: z.ZodString }>
>({
  id: 'test.where',
  toolName: 'test_where',
  kind: 'location',
  effect: 'read',
  title: 'Where',
  description: 'Where the owner is',
  input: z.object({}),
  output: z.object({ at: z.string() }),
  approval: { rule: { match: 'exact' }, asks: 'wants to know where you are', purpose: 'Where' },
  shareable: false,
  run: async (context) => ({ at: context.account.subject }),
});

const fake = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  kinds: ['calendar', 'location'],
  settings: z.object({ id: z.string() }),
  auth: {
    type: 'oauth2',
    authorizeUrl: ({ state }) => `https://provider.example/auth?state=${state}`,
    exchange: async () => ({ accessToken: 'a', refreshToken: 'r', expiresAt: null, scopes: [] }),
    refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
    identify: async () => ({ subject: 'acct-1', label: 'acct-1@provider.example' }),
  },
  capabilities: [range, search, send, where],
});

/** A phone that answers for the owner, as a device calendar does. */
const phone = defineConnector({
  id: 'phone',
  displayName: 'Phone',
  kinds: ['calendar'],
  settings: z.object({ id: z.string() }),
  auth: { type: 'device', answersAtOnce: false, canHold: true },
  capabilities: [range],
});

const PEOPLE = [
  { id: idOf('user', 'owner'), email: 'owner@example.com', username: 'olive', name: 'Olive' },
  { id: idOf('user', 'asker'), email: 'asker@example.com', username: 'riley', name: 'Riley' },
];
const people: People = {
  find: async (t) =>
    PEOPLE.find((p) => p.email === t.toLowerCase() || p.username === t.toLowerCase()) ?? null,
  get: async (id) => PEOPLE.find((p) => p.id === id) ?? null,
};

const PUBLIC_URL = 'https://tenant.example';
const HOUR = 3_600_000;

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let links: ShareLinks;
/** The options `links` was made with, for a second set of links on the same store. */
let linkOptions: ConstructorParameters<typeof ShareLinks>[0];
let permissions: Permissions;
let now: Date;
let accountId: string;

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());

beforeEach(async () => {
  await harness.reset();
  for (const p of PEOPLE) await harness.addUser(p.id, p.email);
  now = new Date('2026-10-17T12:00:00Z');
  asked = [];
  const registry = new ConnectorRegistry().add(fake, { id: 'x' }).add(phone, { id: 'p' });
  const vault = await Vault.fromKey(Vault.generateKey());
  const connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: PUBLIC_URL,
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
  });
  const access = new Access({
    log: storage.system.accessLog,
    registry,
    connections,
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
  });
  linkOptions = {
    store: storage.system.shareLinks,
    access,
    connections,
    people,
    publicUrl: PUBLIC_URL,
    now: () => now,
  };
  links = new ShareLinks(linkOptions);
  permissions = new Permissions({
    store: storage.system.permissions,
    actions: storage.system.actions,
    vault,
    access,
    connections,
    people,
    links,
    waitMs: 0,
    now: () => now,
  });
  const url = new URL(await connections.start(idOf('user', 'owner'), 'fake'));
  accountId = (
    await connections.complete(
      idOf('user', 'owner'),
      'fake',
      url.searchParams.get('state')!,
      'good',
    )
  ).id;
});

const RANGE = { from: '2026-10-18T00:00:00Z', to: '2026-10-19T00:00:00Z' };
const newLink = (over: Partial<NewLink> = {}): NewLink => ({
  capability: 'test.range',
  connectionId: idOf('connection', accountId),
  input: RANGE,
  expiresInHours: 24,
  maxUses: 2,
  returnedFields: null,
  label: 'For Sam',
  ...over,
});

describe('making a link', () => {
  test('keeps only the token’s hash, and its inputs without paging', async () => {
    const { link, token } = await links.create(
      idOf('user', 'owner'),
      newLink({ input: { ...RANGE, page_size: 5 } }),
    );
    expect(token).toMatch(/^envoy_link_[A-Za-z0-9_-]{43}$/);
    expect(link.tokenHash).toBe(await hashLinkToken(token));
    expect(link.tokenPrefix).toBe(token.slice('envoy_link_'.length, 'envoy_link_'.length + 12));
    expect(link).toMatchObject({
      ownerId: idOf('user', 'owner'),
      capability: 'test.range',
      input: RANGE,
      validFrom: now,
      expiresAt: new Date(now.getTime() + 24 * HOUR),
      maxUses: 2,
      uses: 0,
      label: 'For Sam',
    });
    expect(JSON.stringify(link)).not.toContain(token);
  });

  test("starts tokens with the server's prefix, and still takes `envoy_link_` (D112)", async () => {
    const own = new ShareLinks({ ...linkOptions, tokenPrefix: 'acme_link' });
    const made = await own.create(idOf('user', 'owner'), newLink());
    expect(made.token).toMatch(/^acme_link_[A-Za-z0-9_-]{43}$/);
    expect(made.link.tokenPrefix).toBe(made.token.slice('acme_link_'.length).slice(0, 12));
    expect((await own.byToken(made.token))?.id).toBe(made.link.id);
    const standard = await links.create(idOf('user', 'owner'), newLink());
    expect((await own.byToken(standard.token))?.id).toBe(standard.link.id);
    expect(await own.byToken('other_link_x')).toBeNull();
    expect(own.tokenOf(`${PUBLIC_URL}/app/share#${made.token}`)).toBe(made.token);
    expect(looksLikeLinkToken(made.token)).toBe(false);
    expect(looksLikeLinkToken(made.token, 'acme_link')).toBe(true);
  });

  test('refuses rather than narrows what the owner asked', async () => {
    const refused = (over: Partial<NewLink>) => links.create(idOf('user', 'owner'), newLink(over));
    await expect(
      refused({ capability: 'test.send', input: { to: 'a@b.c' } }),
    ).rejects.toMatchObject({ reason: 'template_not_shareable' });
    await expect(refused({ capability: 'test.where', input: {} })).rejects.toMatchObject({
      reason: 'template_not_shareable',
    });
    await expect(refused({ expiresInHours: 0 })).rejects.toMatchObject({
      reason: 'expiry_required',
    });
    await expect(refused({ expiresInHours: 169 })).rejects.toMatchObject({
      reason: 'expiry_too_long',
    });
    await expect(refused({ maxUses: 0 })).rejects.toMatchObject({ reason: 'max_uses_invalid' });
    await expect(
      refused({ connectionId: idOf('connection', crypto.randomUUID()) }),
    ).rejects.toMatchObject({
      reason: 'connector_not_found',
    });
    await expect(refused({ input: { from: RANGE.from } })).rejects.toMatchObject({
      reason: 'window_required',
    });
    await expect(
      refused({ input: { from: '2026-10-01T00:00:00Z', to: '2026-11-15T00:00:00Z' } }),
    ).rejects.toMatchObject({ reason: 'window_too_long' });
    await expect(refused({ capability: 'test.search', input: {} })).rejects.toMatchObject({
      reason: 'invalid_input',
    });
    expect(await storage.system.shareLinks.list(idOf('user', 'owner'))).toEqual([]);
  });

  test('never for an account a phone answers for', async () => {
    const device = await storage.system.connections.save({
      ownerId: idOf('user', 'owner'),
      connector: 'phone',
      subject: 'install-1',
      label: 'Pixel',
      scopes: [],
      accessToken: '',
      refreshToken: null,
      expiresAt: null,
    });
    await expect(
      links.create(idOf('user', 'owner'), newLink({ connectionId: device.id })),
    ).rejects.toMatchObject({ reason: 'template_not_shareable' });
  });

  test(`at most ${LINK_MAX_ACTIVE} live at once; ended ones do not count`, async () => {
    for (let i = 0; i < LINK_MAX_ACTIVE; i++) await links.create(idOf('user', 'owner'), newLink());
    await expect(links.create(idOf('user', 'owner'), newLink())).rejects.toMatchObject({
      reason: 'too_many_active_links',
    });
    const [first] = await links.list(idOf('user', 'owner'));
    await links.revoke(idOf('user', 'owner'), first!.id, null);
    await links.create(idOf('user', 'owner'), newLink());
  });
});

describe('reading through a link', () => {
  test('a first page spends a use, a further page does not, and the log names the link', async () => {
    const { link, token } = await links.create(idOf('user', 'owner'), newLink());
    const first = await links.redeem(token, {});
    expect(first.result.output).toMatchObject({
      items: [{ id: RANGE.from }],
      next: expect.any(String),
    });
    expect(asked).toEqual([`acct-1:${RANGE.from}..${RANGE.to}:`]);
    const next = (first.result.output as { next: string }).next;
    await links.redeem(token, { cursor: next });
    expect((await storage.system.shareLinks.get(link.id))?.uses).toBe(1);
    const log = await storage.system.accessLog.list(idOf('user', 'owner'));
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({
      shareLinkId: link.id,
      permissionId: null,
      requesterId: null,
      actor: 'link',
      outcome: 'ok',
    });
  });

  test('refused once used up, ended, revoked or not valid', async () => {
    const { link, token } = await links.create(idOf('user', 'owner'), newLink({ maxUses: 1 }));
    const first = await links.redeem(token, {});
    await expect(links.redeem(token, {})).rejects.toMatchObject({ reason: 'link_exhausted' });
    // A further page of the read it paid for still works.
    await links.redeem(token, { cursor: (first.result.output as { next: string }).next });
    await expect(links.redeem('envoy_link_nope', {})).rejects.toMatchObject({
      reason: 'link_not_found',
    });
    await expect(links.redeem('not a token', {})).rejects.toMatchObject({
      reason: 'link_not_found',
    });

    const other = await links.create(idOf('user', 'owner'), newLink());
    now = new Date(now.getTime() + 25 * HOUR);
    await expect(links.redeem(other.token, {})).rejects.toMatchObject({ reason: 'grant_expired' });
    now = new Date('2026-10-17T12:00:00Z');
    expect(await links.revoke(idOf('user', 'owner'), other.link.id, 'done')).toMatchObject({
      status: 'revoked',
      revokeReason: 'done',
    });
    // Revoking again answers it as it is.
    expect(await links.revoke(idOf('user', 'owner'), other.link.id, null)).toMatchObject({
      revokeReason: 'done',
    });
    await expect(links.redeem(other.token, {})).rejects.toMatchObject({ reason: 'grant_revoked' });
    await expect(links.revoke(idOf('user', 'asker'), link.id, null)).rejects.toMatchObject({
      reason: 'share_link_not_found',
    });
    await expect(links.redeem(token, { pageSize: 500 })).rejects.toMatchObject({
      reason: 'link_exhausted',
    });
  });

  test('a cursor belongs to the link it came from', async () => {
    const one = await links.create(idOf('user', 'owner'), newLink());
    const two = await links.create(idOf('user', 'owner'), newLink());
    const first = await links.redeem(one.token, {});
    await expect(
      links.redeem(two.token, { cursor: (first.result.output as { next: string }).next }),
    ).rejects.toMatchObject({ reason: 'cursor_mismatch:grant' });
  });
});

describe('saved links', () => {
  test('a link is saved from its token or this server’s share page, once, reading nothing', async () => {
    const { link, token } = await links.create(idOf('user', 'owner'), newLink());
    const saved = await links.save(
      idOf('user', 'asker'),
      `${PUBLIC_URL}/app/share#${token}`,
      'Sam’s week',
    );
    expect(saved.link.id).toBe(link.id);
    expect(saved.saved).toMatchObject({ userId: idOf('user', 'asker'), nickname: 'Sam’s week' });
    expect((await links.save(idOf('user', 'asker'), token, null)).saved.id).toBe(saved.saved.id);
    expect(asked).toEqual([]);
    expect((await storage.system.shareLinks.get(link.id))?.uses).toBe(0);
    await expect(
      links.save(idOf('user', 'asker'), `https://elsewhere.example/app/share#${token}`, null),
    ).rejects.toMatchObject({ reason: 'share_link_invalid' });
    await expect(links.save(idOf('user', 'asker'), 'envoy_link_nope', null)).rejects.toMatchObject({
      reason: 'share_link_not_found',
    });
  });

  test('a used-up link is saved only by someone who saved it already', async () => {
    const { token } = await links.create(idOf('user', 'owner'), newLink({ maxUses: 1 }));
    await links.save(idOf('user', 'asker'), token, null);
    await links.redeem(token, {});
    await links.save(idOf('user', 'asker'), token, null);
    await expect(links.save(idOf('user', 'owner'), token, null)).rejects.toMatchObject({
      reason: 'link_exhausted',
    });
  });

  test('an assistant reads through one by naming it, with exactly its inputs', async () => {
    const { link, token } = await links.create(idOf('user', 'owner'), newLink());
    const { saved } = await links.save(idOf('user', 'asker'), token, 'week');
    const caller = { userId: idOf('user', 'asker'), clientId: 'claude' };
    const outcome = await permissions.call({
      caller,
      target: `link:${saved.id}`,
      capability: 'test.range',
      input: RANGE,
    });
    expect(outcome).toMatchObject({
      status: 'succeeded',
      permission: null,
      owner: { id: 'owner' },
    });
    expect((await storage.system.shareLinks.get(link.id))?.uses).toBe(1);
    // By its name too, and in any case.
    expect(
      await permissions.call({ caller, target: 'WEEK', capability: 'test.range', input: RANGE }),
    ).toMatchObject({ status: 'succeeded' });
    await expect(
      permissions.call({
        caller,
        target: `link:${saved.id}`,
        capability: 'test.range',
        input: { ...RANGE, to: '2026-10-20T00:00:00Z' },
      }),
    ).rejects.toMatchObject({ reason: 'share_link_input_mismatch' });
    await expect(
      permissions.call({
        caller,
        target: `link:${saved.id}`,
        capability: 'test.search',
        input: { query: 'x' },
      }),
    ).rejects.toMatchObject({ reason: 'share_link_template_mismatch' });
    await expect(
      permissions.call({
        caller,
        target: `link:${saved.id}`,
        capability: 'test.send',
        input: { to: 'a@b.c' },
      }),
    ).rejects.toMatchObject({ reason: 'share_link_read_only' });
    await expect(
      permissions.call({
        caller,
        target: `link:${saved.id}`,
        capability: 'test.range',
        input: RANGE,
        account: 'acct-1@provider.example',
      }),
    ).rejects.toMatchObject({ reason: 'share_link_read_only' });
    // Someone else's saved link names nothing.
    await expect(
      permissions.call({
        caller: { userId: idOf('user', 'owner'), clientId: 'claude' },
        target: `link:${saved.id}`,
        capability: 'test.range',
        input: RANGE,
      }),
    ).rejects.toMatchObject({ reason: 'target_not_found' });
    // Removed, it reads no more.
    await links.remove(idOf('user', 'asker'), saved.id);
    await expect(
      permissions.call({
        caller,
        target: `link:${saved.id}`,
        capability: 'test.range',
        input: RANGE,
      }),
    ).rejects.toMatchObject({ reason: 'target_not_found' });
  });

  test('a share link named as the target is saved as it is read', async () => {
    const { token } = await links.create(idOf('user', 'owner'), newLink());
    const outcome = await permissions.call({
      caller: { userId: idOf('user', 'asker'), clientId: 'claude' },
      target: token,
      capability: 'test.range',
      input: RANGE,
    });
    expect(outcome.status).toBe('succeeded');
    expect(await links.saved(idOf('user', 'asker'))).toHaveLength(1);
  });

  test('a name both a person and a saved link have is ambiguous', async () => {
    const { token } = await links.create(idOf('user', 'owner'), newLink());
    await links.save(idOf('user', 'asker'), token, 'olive');
    await expect(
      permissions.call({
        caller: { userId: idOf('user', 'asker'), clientId: 'claude' },
        target: 'olive',
        capability: 'test.range',
        input: RANGE,
      }),
    ).rejects.toMatchObject({ reason: 'target_ambiguous' });
  });
});
