/**
 * A deployment's credential broker (D104), with a broker shaped like
 * Composio's: one connected account per kind of data, each consented
 * separately, a JSON proxy that signs calls, and a tool for what the proxy
 * cannot carry (a multipart import). Embassy keeps only the broker's handle.
 */
import { idOf } from '@embassys/storage';
import {
  ConnectorError,
  ConnectorRegistry,
  defineCapability,
  defineConnector,
  oauth2Auth,
  type Fetch,
} from '@embassys/connector-sdk';
import type { Storage } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { Access, Connections, Vault, type CredentialBroker } from '../src/index.ts';
import { own } from './grants.ts';

const API = 'https://api.provider.example';
const UPLOAD = 'https://upload.provider.example/files';
const READ_SCOPES: Record<string, string> = {
  calendar: 'calendar.read',
  document: 'docs.read',
  email: 'mail.read',
};

/** A connector of the provider's own, written for its own OAuth flow, unchanged under a broker. */
const agenda = defineCapability({
  id: 'test.agenda',
  toolName: 'test_agenda',
  kind: 'calendar',
  effect: 'read',
  title: 'Agenda',
  description: 'Lists events',
  input: z.object({ day: z.string() }),
  output: z.object({ events: z.array(z.object({ id: z.string(), title: z.string() })) }),
  list: { records: 'events' },
  approval: { rule: { match: 'exact' }, asks: 'wants your agenda', purpose: 'See your agenda' },
  async run(context, input) {
    return context.http.json(`${API}/events`, {
      query: { day: input.day },
      schema: z.object({ events: z.array(z.object({ id: z.string(), title: z.string() })) }),
    });
  },
});

/** Creating a document is a multipart upload, as Drive's Markdown import is. */
const createDocument = defineCapability({
  id: 'test.create_document',
  toolName: 'test_create_document',
  kind: 'document',
  effect: 'write',
  title: 'Create a document',
  description: 'Imports Markdown as a new document',
  input: z.object({ title: z.string(), markdown: z.string() }),
  output: z.object({ id: z.string() }),
  approval: { rule: { match: 'exact' }, asks: 'wants to write', purpose: 'Write' },
  async run(context, input) {
    const boundary = 'b-1';
    const body =
      `--${boundary}\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ name: input.title })}\r\n` +
      `--${boundary}\r\ncontent-type: text/markdown\r\n\r\n${input.markdown}\r\n--${boundary}--`;
    return context.http.json(UPLOAD, {
      method: 'POST',
      body,
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      schema: z.object({ id: z.string() }),
    });
  },
});

const mail = defineCapability({
  id: 'test.mail',
  toolName: 'test_mail',
  kind: 'email',
  effect: 'read',
  title: 'Mail',
  description: 'Lists mail',
  input: z.object({}),
  output: z.object({ count: z.number() }),
  approval: { rule: { match: 'exact' }, asks: 'wants your mail', purpose: 'See your mail' },
  async run(context) {
    return context.http.json(`${API}/mail`, { schema: z.object({ count: z.number() }) });
  },
});

const provider = defineConnector({
  id: 'provider',
  displayName: 'Provider',
  kinds: ['calendar', 'document', 'email'],
  settings: z.object({ clientId: z.string(), clientSecret: z.string() }),
  auth: oauth2Auth({
    authorizeUrl: 'https://accounts.provider.example/authorize',
    tokenUrl: 'https://accounts.provider.example/token',
    client: (settings: { clientId: string; clientSecret: string }) => ({
      id: settings.clientId,
      secret: settings.clientSecret,
    }),
    scopes: (kinds) => ['openid', ...kinds.map((kind) => READ_SCOPES[kind]!)],
    identify: () => Promise.reject(new Error('never called under a broker')),
    // As Google's: connecting everything needs the calendar read.
    checkScopes: (scopes, kinds) => {
      const kind = kinds.includes('calendar') ? 'calendar' : kinds[0]!;
      return scopes.includes(READ_SCOPES[kind]!) ? null : `${kind} was not granted`;
    },
  }),
  mapError: (response) =>
    response.status === 403 ? new ConnectorError('insufficient_scope', '403') : null,
  capabilities: [agenda, createDocument, mail],
});

interface Account {
  id: string;
  subject: string;
  kind: string;
  active: boolean;
}

/**
 * A broker shaped like Composio: each kind of data is its own connected
 * account, consented one after another; Embassy's handle names the provider
 * account's record of them. Its own service is the `broker.example` the
 * platform's fetch reaches.
 */
function composioLike() {
  const attempts = new Map<string, { kinds: string[]; scopes: string[]; redirectUri: string }>();
  const codes = new Map<string, { accounts: Account[]; scopes: string[] }>();
  const records = new Map<string, Account[]>();
  const calls: { kind: string; request: Request }[] = [];
  const seen = { refreshes: 0, revoked: [] as string[] };
  let next = 0;

  const broker: CredentialBroker = {
    async authorize({ kinds, scopes, redirectUri, state }) {
      attempts.set(state, { kinds, scopes, redirectUri });
      return `https://broker.example/connect?${new URLSearchParams({ state, kind: kinds[0]! })}`;
    },
    async exchange({ code, kinds }) {
      const given = codes.get(code);
      codes.delete(code);
      if (!given) throw new ConnectorError('upstream_error', 'unknown code');
      const subjects = new Set(given.accounts.map((a) => a.subject));
      if (subjects.size !== 1) throw new ConnectorError('upstream_error', 'several accounts');
      const subject = [...subjects][0]!;
      // The account's handle: its own when it connected before.
      const handle =
        [...records].find(([, accounts]) => accounts[0]?.subject === subject)?.[0] ?? `h-${++next}`;
      const merged = [
        ...(records.get(handle) ?? []).filter(
          (a) => !given.accounts.some((g) => g.kind === a.kind),
        ),
        ...given.accounts,
      ];
      records.set(handle, merged);
      // The scopes in Embassy's terms: what it asked for the kinds now connected.
      const connected = new Set(merged.map((a) => a.kind));
      return {
        account: { subject, label: `${subject}@provider.example` },
        scopes: given.scopes.filter(
          (scope) =>
            scope === 'openid' || kinds.some((k) => connected.has(k) && READ_SCOPES[k] === scope),
        ),
        handle,
        expiresAt: new Date('2026-10-18T12:00:00Z'),
      };
    },
    async refresh({ handle }) {
      seen.refreshes++;
      const accounts = records.get(handle)?.filter((a) => a.active) ?? [];
      if (!accounts.length) throw new ConnectorError('reconnect_required', 'no active account');
      return {
        scopes: ['openid', ...accounts.map((a) => READ_SCOPES[a.kind]!)],
        expiresAt: new Date('2026-10-19T12:00:00Z'),
      };
    },
    async revoke({ handle }) {
      seen.revoked.push(handle);
      records.delete(handle);
    },
    async authenticate(request, { handle, kind, next: send }) {
      calls.push({ kind, request: request.clone() });
      const account = records.get(handle)?.find((a) => a.kind === kind && a.active);
      if (!account) return new Response('{"error":"not connected"}', { status: 403 });
      const type = request.headers.get('content-type') ?? '';
      if (type.startsWith('multipart/related')) {
        // The proxy takes JSON only: an import runs as the broker's own tool.
        const boundary = /boundary=([^;]+)/.exec(type)![1]!;
        const parts = (await request.text())
          .split(`--${boundary}`)
          .slice(1, -1)
          .map((part) => part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, ''));
        const metadata = JSON.parse(parts[0]!) as { name: string };
        const made = await send('https://broker.example/tools/create_document', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ account: account.id, title: metadata.name, markdown: parts[1] }),
        });
        const result = (await made.json()) as { data: { documentId: string } };
        return Response.json({ id: result.data.documentId });
      }
      const proxied = await send('https://broker.example/proxy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account: account.id,
          method: request.method,
          endpoint: request.url,
          ...(request.body ? { body: await request.json() } : {}),
        }),
        signal: request.signal,
      });
      const result = (await proxied.json()) as { status: number; data: unknown };
      return Response.json(result.data, { status: result.status });
    },
  };

  /**
   * The person consents at the broker for each kind, as `subject`, and the
   * browser comes back to Embassy's callback with a code.
   */
  function consent(authorizeUrl: string, subject: string, kinds?: string[]) {
    const state = new URL(authorizeUrl).searchParams.get('state')!;
    const attempt = attempts.get(state)!;
    const accounts = (kinds ?? attempt.kinds).map((kind) => ({
      id: `ca-${++next}`,
      subject,
      kind,
      active: true,
    }));
    const code = `code-${++next}`;
    codes.set(code, { accounts, scopes: attempt.scopes });
    return { state, code, callback: attempt.redirectUri };
  }

  return { broker, consent, records, calls, seen };
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let storage: Storage;
let connections: Connections;
let access: Access;
let broker: ReturnType<typeof composioLike>;
let now: Date;
/** What reached the platform's fetch: only the broker's own service, never the provider. */
let reached: string[];

beforeAll(async () => {
  harness = await testStorage();
  storage = harness.storage;
});
afterAll(() => harness.close());

beforeEach(async () => {
  await harness.reset();
  await harness.addUser('owner', 'owner@example.com');
  now = new Date('2026-10-17T12:00:00Z');
  broker = composioLike();
  reached = [];
  const fetch: Fetch = async (input, init) => {
    const request = new Request(input, init);
    reached.push(request.url);
    if (request.url === 'https://broker.example/proxy') {
      const call = (await request.json()) as { endpoint: string; method: string };
      if (call.method === 'GET' && call.endpoint === `${API}/events?day=2026-10-17`)
        return Response.json({ status: 200, data: { events: [{ id: 'e1', title: 'Standup' }] } });
      if (call.endpoint === `${API}/mail`)
        return Response.json({ status: 200, data: { count: 2 } });
      return Response.json({ status: 404, data: { error: 'not found' } });
    }
    if (request.url === 'https://broker.example/tools/create_document') {
      const call = (await request.json()) as { title: string; markdown: string };
      return Response.json({ data: { documentId: `doc:${call.title}:${call.markdown}` } });
    }
    throw new Error(`no network for ${request.url}`);
  };
  const registry = new ConnectorRegistry().brokered(provider);
  const vault = await Vault.fromKey(Vault.generateKey());
  const credentials = { provider: broker.broker };
  connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch,
    credentials,
    now: () => now,
  });
  access = new Access({
    log: storage.system.accessLog,
    registry,
    connections,
    fetch,
    now: () => now,
  });
});

async function connect(subject = 'acct-1', kinds?: string[]) {
  const url = await connections.start(idOf('user', 'owner'), 'provider');
  const back = broker.consent(url, subject, kinds);
  expect(back.callback).toBe('https://tenant.example/v1/connections/provider/callback');
  return connections.complete(idOf('user', 'owner'), 'provider', back.state, back.code);
}

describe('a credential broker', () => {
  test("connects through the broker's page, and keeps only its handle, sealed", async () => {
    const url = await connections.start(idOf('user', 'owner'), 'provider');
    expect(url).toMatch(/^https:\/\/broker\.example\/connect\?/);
    const back = broker.consent(url, 'acct-1');
    const connection = await connections.complete(
      idOf('user', 'owner'),
      'provider',
      back.state,
      back.code,
    );
    expect(connection).toMatchObject({
      connector: 'provider',
      label: 'acct-1@provider.example',
      // The broker's managed scopes never appear: it reports Embassy's own.
      scopes: ['openid', 'calendar.read', 'docs.read', 'mail.read'],
    });
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    expect(row!.subject).toBe('acct-1');
    const handle = await connections.handle(row!);
    expect(handle).toMatch(/^h-\d+$/);
    const tokens = await storage.system.connections.secrets(row!.id);
    expect(tokens!.accessToken).not.toContain(handle);
    expect(tokens!.refreshToken).toBeNull();
    // Nobody called the provider's token or identity endpoints.
    expect(reached).toEqual([]);
  });

  test('refuses consent the broker reports without what the connector needs', async () => {
    await expect(connect('acct-1', ['document'])).rejects.toMatchObject({
      reason: 'consent_incomplete',
    });
  });

  test("signs each call through the broker, for the capability's kind", async () => {
    await connect();
    const result = await access.run(own('owner'), {
      actor: 'client-1',
      capability: 'test.agenda',
      input: { day: '2026-10-17' },
    });
    expect(result.output).toMatchObject({ events: [{ id: 'e1', title: 'Standup' }] });
    expect(broker.calls).toHaveLength(1);
    const { kind, request } = broker.calls[0]!;
    expect(kind).toBe('calendar');
    expect(request.url).toBe(`${API}/events?day=2026-10-17`);
    // Embassy has no token to add; the broker signs the call.
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.redirect).toBe('manual');
    expect(reached).toEqual(['https://broker.example/proxy']);
  });

  test('carries a non-JSON upload to the broker as it is', async () => {
    await connect();
    const result = await access.run(own('owner'), {
      actor: 'client-1',
      capability: 'test.create_document',
      input: { title: 'Notes', markdown: '# Hello' },
    });
    expect(result.output).toEqual({ id: 'doc:Notes:# Hello' });
    const { kind, request } = broker.calls[0]!;
    expect(kind).toBe('document');
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('multipart/related; boundary=b-1');
    expect(await request.text()).toContain('\r\n\r\n# Hello\r\n--b-1--');
    expect(reached).toEqual(['https://broker.example/tools/create_document']);
  });

  test("a kind the broker has no account for answers as the provider's refusal", async () => {
    // Consent for the calendar only, as an owner who unticks the rest.
    await connect('acct-1', ['calendar']);
    const mail = () => access.run(own('owner'), { actor: 'c', capability: 'test.mail', input: {} });
    await expect(mail()).rejects.toMatchObject({ reason: 'insufficient_scope' });
    // Consenting to mail later adds it to the same handle.
    await connect('acct-1', ['email']);
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    const accounts = broker.records.get(await connections.handle(row!))!;
    expect(accounts.map((a) => a.kind)).toEqual(['calendar', 'email']);
    expect((await mail()).output).toEqual({ count: 2 });
    accounts[1]!.active = false;
    await expect(mail()).rejects.toMatchObject({ reason: 'insufficient_scope' });
  });

  test('asks the broker again once its time has passed, once for calls made together', async () => {
    await connect();
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    now = new Date('2026-10-18T12:00:01Z');
    const handles = await Promise.all([connections.handle(row!), connections.handle(row!)]);
    expect(new Set(handles).size).toBe(1);
    expect(broker.seen.refreshes).toBe(1);
    const [refreshed] = await storage.system.connections.list(idOf('user', 'owner'));
    expect(refreshed!.expiresAt?.toISOString()).toBe('2026-10-19T12:00:00.000Z');

    // An account the broker no longer has must be connected again.
    for (const account of broker.records.get(handles[0]!)!) account.active = false;
    now = new Date('2026-10-19T12:00:01Z');
    await expect(
      access.run(own('owner'), {
        actor: 'c',
        capability: 'test.agenda',
        input: { day: '2026-10-17' },
      }),
    ).rejects.toMatchObject({ reason: 'reconnect_required' });
    const [marked] = await storage.system.connections.list(idOf('user', 'owner'));
    expect(marked!.status).toBe('reconnect_required');
  });

  test('removing the account revokes it at the broker, by its handle', async () => {
    const connection = await connect();
    const [row] = await storage.system.connections.list(idOf('user', 'owner'));
    const handle = await connections.handle(row!);
    expect(await connections.remove(idOf('user', 'owner'), connection.id)).toBe(true);
    expect(broker.seen.revoked).toEqual([handle]);
    expect(broker.records.has(handle)).toBe(false);
  });
});
