/**
 * A third party's connector, added as a plugin (D109) without changing the
 * server: a fake "notes" provider with a kind of data of its own, settings
 * with a secret and headless variables. The admin saves its settings on its
 * guide, an owner connects an account and an assistant lists and calls its
 * tool; a headless deployment sets the same settings from its variables.
 */
import {
  defineCapability,
  defineConnector,
  defineConnectorPlugin,
  defineKind,
  oauth2Auth,
  secret,
  type RunContext,
} from '@embassys/connector-sdk';
import { Keyring, type CredentialBroker } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { GuideData } from '@embassys/contracts';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { ConnectorPlugins } from '../src/connectors.ts';
import {
  createEmbassy,
  defaultConnectors,
  embassyOptionsFromEnv,
  settingsFromEnv,
} from '../src/index.ts';
import { Settings, SETTINGS_KEY } from '../src/settings.ts';
import { allowReads, assistantToken, BASE, Browser, SECRET, setUp, toolCall } from './helpers.ts';

const NOTES = 'https://api.notes.example';
const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const API_KEY = 'notes-api-key-0123456789';

const note = defineKind({
  id: 'note',
  label: 'Note',
  record: z.object({ id: z.string(), title: z.string(), body: z.string().nullable() }),
});

const settings = z.object({
  workspace: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]+$/, 'must be the workspace’s short name'),
  apiKey: secret(z.string().min(8)),
});
type NotesSettings = z.infer<typeof settings>;

const readNotes = defineCapability({
  id: 'notes.find',
  toolName: 'read_notes',
  kind: 'note',
  effect: 'read',
  title: 'Read notes',
  description: 'Finds the owner’s notes whose text contains the query.',
  input: z.object({ query: z.string().max(200) }),
  output: z.object({ notes: z.array(note.record) }),
  list: { records: 'notes', orderBy: 'title' },
  approval: { rule: { match: 'exact' }, asks: 'wants to read your notes', purpose: 'Read notes' },
  run: (context: RunContext<NotesSettings>, input) =>
    context.http.json(`${NOTES}/search`, {
      query: { q: input.query, workspace: context.settings.workspace },
      schema: z.object({ notes: z.array(note.record) }),
    }),
});

const notes = defineConnector({
  id: 'notes',
  displayName: 'Acme Notes',
  kinds: ['note'],
  defines: [note],
  settings,
  auth: oauth2Auth<NotesSettings>({
    authorizeUrl: `${NOTES}/oauth/authorize`,
    tokenUrl: `${NOTES}/oauth/token`,
    client: (s) => ({ id: s.workspace, secret: s.apiKey }),
    scopes: () => ['notes.read'],
    identify: async (http) => {
      const me = await http.json(`${NOTES}/me`, {
        schema: z.object({ id: z.string(), email: z.string() }),
      });
      return { subject: me.id, label: me.email };
    },
  }),
  capabilities: [readNotes],
});

const notesPlugin = defineConnectorPlugin({
  connector: notes,
  setupGuide: {
    intro: ['Make an API key in Acme Notes, then paste it here.'],
    steps: [{ id: 'key', title: 'Make an API key', text: ['Settings, API, New key.'] }],
    fields: [
      { name: 'workspace', label: 'Workspace', step: 'key' },
      { name: 'apiKey', label: 'API key' },
    ],
    noun: 'API key',
    afterwards: [],
    check: { capability: 'notes.find', input: { query: 'hello' } },
  },
  env: 'EMBASSY_NOTES_',
  clientContract: {
    services: { note: { slug: 'acme_notes', name: 'Acme Notes' } },
    capabilities: { 'notes.find': { template: { ref: 'notes.find@1', name: 'Read notes' } } },
  },
});

const connectors = [...defaultConnectors(), notesPlugin];

/** The notes provider and the assistant's metadata document. */
async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.href === `${NOTES}/oauth/token`) {
    const form = new URLSearchParams(await request.text());
    expect(form.get('client_secret')).toBe(API_KEY);
    return Response.json({ access_token: 'notes-token', expires_in: 3600, scope: 'notes.read' });
  }
  if (url.href === `${NOTES}/me`) return Response.json({ id: 'n-1', email: 'ada@notes.example' });
  if (url.pathname === '/search') {
    expect(url.searchParams.get('workspace')).toBe('acme');
    expect(request.headers.get('authorization')).toBe('Bearer notes-token');
    return Response.json({ notes: [{ id: 'a', title: 'Groceries', body: 'eggs' }] });
  }
  return new Response('unexpected', { status: 599 });
}

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const admin = new Browser(() => app);

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }, { connectors }),
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    connectors,
  }));
  await setUp(admin);
});
afterAll(() => harness.close());

async function guide(): Promise<GuideData> {
  return (await (await admin.request('/v1/admin/connectors/notes')).json()) as GuideData;
}

describe('the admin', () => {
  test('finds its guide on the admin page, beside Google, Microsoft and Todoist', async () => {
    const data = (await (await admin.request('/v1/admin')).json()) as {
      connectors: { id: string; noun: string; saved: unknown; services: unknown }[];
    };
    expect(data.connectors.map((c) => c.id)).toEqual(['google', 'microsoft', 'todoist', 'notes']);
    expect(data.connectors[3]).toEqual({
      id: 'notes',
      displayName: 'Acme Notes',
      noun: 'API key',
      saved: null,
      brokered: false,
      services: [{ slug: 'acme_notes', name: 'Acme Notes', on: true }],
      expires: null,
    });
    expect((await guide()).fields).toEqual([
      { name: 'workspace', label: 'Workspace', secret: false, value: null },
      { name: 'apiKey', label: 'API key', secret: true, value: null },
    ]);
  });

  test('is told what is wrong with a field, by its label', async () => {
    const wrong = await admin.json('/v1/admin/connectors/notes', {
      workspace: 'Not A Name',
      apiKey: API_KEY,
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({
      message: 'The workspace must be the workspace’s short name.',
      details: { redo: 'key' },
    });
    const missing = await admin.json('/v1/admin/connectors/notes', { workspace: 'acme' });
    expect(await missing.json()).toMatchObject({ message: 'Paste the API key too.' });
  });

  test('saves its settings, the secret sealed and never shown again', async () => {
    const saved = await admin.json('/v1/admin/connectors/notes', {
      workspace: 'acme',
      apiKey: API_KEY,
    });
    expect(await saved.json()).toEqual({
      notice: 'API key saved. Now connect your own account to check it.',
    });
    const data = await guide();
    expect(data.saved).toBe(true);
    expect(data.fields.map((field) => field.value)).toEqual(['acme', null]);
    expect(JSON.stringify(data)).not.toContain(API_KEY);
    const raw = (await harness.storage.system.settings.get(SETTINGS_KEY))!;
    expect(raw).not.toContain(API_KEY);
    expect(JSON.parse(raw)).toMatchObject({
      version: 1,
      connectors: { notes: { settings: { workspace: 'acme', apiKey: expect.any(String) } } },
    });
    // Saving again without the secret keeps it.
    await admin.json('/v1/admin/connectors/notes', { workspace: 'acme' });
    expect((await guide()).saved).toBe(true);
  });
});

describe('a deployment that brokers its credentials', () => {
  test('registers it brokered with nothing saved, and the admin page says so', async () => {
    const own = await testStorage();
    try {
      const embassy = await createEmbassy({
        ...embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET }, { connectors }),
        storage: own.storage,
        platform: { fetch: outbound, fetchClientMetadata: outbound },
        security: { credentials: { notes: {} as CredentialBroker } },
        connectors,
      });
      const browser = new Browser(() => embassy.app);
      await setUp(browser);
      const data = (await (await browser.request('/v1/admin')).json()) as {
        connectors: { id: string; brokered: boolean }[];
      };
      expect(data.connectors.map((c) => [c.id, c.brokered])).toEqual([
        ['google', false],
        ['microsoft', false],
        ['todoist', false],
        ['notes', true],
      ]);
    } finally {
      await own.close();
    }
  });
});

describe('an owner and their assistant', () => {
  let token: string;

  test('connect an account through the plugin’s OAuth flow', async () => {
    const start = await admin.form('/v1/connections/notes/start', {});
    const location = new URL(start.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(`${NOTES}/oauth/authorize`);
    expect(location.searchParams.get('client_id')).toBe('acme');
    const state = location.searchParams.get('state')!;
    const back = await admin.request(`/v1/connections/notes/callback?state=${state}&code=c`);
    expect(back.status).toBe(302);
    // Their agents read it at once (every tool asks by default, D289).
    await allowReads(admin);
    const listed = (await (await admin.request('/v1/connections')).json()) as {
      connector_slug?: string;
      slug?: string;
    }[];
    expect(JSON.stringify(listed)).toContain('acme_notes');
  });

  test('see its tool listed, and its notes read', async () => {
    token = await assistantToken(() => app, admin, CLIENT, CALLBACK);
    const response = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const text = await response.text();
    const data = text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice(6))
      .at(-1);
    const { tools } = (JSON.parse(data ?? text) as { result: { tools: { name: string }[] } })
      .result;
    expect(tools.map((tool) => tool.name)).toContain('read_notes');
    const read = await toolCall(() => app, token, 'read_notes', { query: 'eggs' });
    expect(JSON.stringify(read)).toContain('Groceries');
  });

  test('the card is told how to draw a kind it has no view of its own for', async () => {
    const response = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_notes', arguments: { query: 'eggs' } },
      }),
    });
    const text = await response.text();
    const line = text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .at(-1);
    const result = (JSON.parse(line ? line.slice(6) : text) as { result: { _meta?: object } })
      .result;
    expect(result._meta).toEqual({
      'ai.embassys/presentation': {
        capability: {
          id: 'notes.find',
          kind: 'note',
          title: 'Read notes',
          effect: 'read',
          renderer: 'generic',
          present: expect.objectContaining({ asks: 'read your notes', theirs: 'read their notes' }),
        },
        kind: expect.objectContaining({
          id: 'note',
          display_name: 'Notes',
          renderer: 'generic',
          fields: { id: 'ID', title: 'Title', body: 'Body' },
        }),
        connectors: {
          acme_notes: expect.objectContaining({ slug: 'acme_notes', display_name: 'Acme Notes' }),
        },
      },
    });
  });
});

describe('the apps', () => {
  test('find its kind, capability, service and contract in the catalog', async () => {
    const response = await app.request(`${BASE}/v1/catalog`);
    const body = (await response.json()) as {
      version: string;
      kinds: { id: string }[];
      capabilities: { id: string; connectors: string[]; present: Record<string, unknown> }[];
      connectors: { slug: string }[];
      contracts: Record<string, string>;
      served_by: Record<string, string[]>;
    };
    expect(body.kinds.find((k) => k.id === 'note')).toEqual({
      id: 'note',
      display_name: 'Notes',
      symbol: 'generic',
      renderer: 'generic',
      noun: { one: 'note', other: 'notes' },
      // After Todoist's tasks, the default connectors' new kind.
      order: 101,
      fields: { id: 'ID', title: 'Title', body: 'Body' },
    });
    expect(body.capabilities.find((c) => c.id === 'notes.find')).toMatchObject({
      kind: 'note',
      effect: 'read',
      pagination: false,
      connectors: ['acme_notes'],
      renderer: 'generic',
      mcp: { tool: 'read_notes' },
      present: {
        purpose: 'Read notes',
        asks: 'read your notes',
        done: { one: 'read 1 note', other: 'read {count} notes' },
      },
    });
    expect(body.connectors.find((c) => c.slug === 'acme_notes')).toEqual({
      slug: 'acme_notes',
      kind: 'note',
      provider: 'notes',
      display_name: 'Acme Notes',
      availability: 'enabled',
      platforms: ['android', 'apple', 'web'],
      connect: 'oauth',
    });
    expect(body.contracts['notes.find']).toBe('notes.find');
    expect(body.served_by['notes.find']).toEqual(['acme_notes']);
    // Envoy's own entries are kept as they are.
    expect(body.kinds.map((k) => k.id)).toContain('email');
    // A changed catalog has its own ETag, which the apps send back.
    const etag = response.headers.get('etag')!;
    expect(etag).toBe(`"${body.version}"`);
    const again = await app.request(`${BASE}/v1/catalog`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
  });

  test('read its contract, and see it offered with its service', async () => {
    const template = (await (await admin.request('/v1/templates/notes.find@1')).json()) as {
      id: string;
      param_schema: { properties: Record<string, unknown> };
    };
    expect(template).toMatchObject({
      slug: 'notes.find',
      version: 1,
      ref: 'notes.find@1',
      name: 'Read notes',
      tool: 'read_notes',
      operation: 'notes.find',
      effect: 'read',
      returned_fields: ['id', 'title', 'body'],
      max_validity_days: 3650,
    });
    expect(template.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/);
    expect(Object.keys(template.param_schema.properties)).toEqual(['query']);
    const offered = (await (await admin.request('/v1/connectors/acme_notes')).json()) as {
      templates: { ref: string; id: string }[];
    };
    expect(offered.templates).toEqual([
      expect.objectContaining({ ref: 'notes.find@1', id: template.id }),
    ]);
  });
});

describe('a headless deployment', () => {
  const ENV = {
    EMBASSY_SECRET: SECRET,
    EMBASSY_HEADLESS: '1',
    EMBASSY_PUBLIC_URL: BASE,
    EMBASSY_OIDC_ISSUER: 'https://auth.example.com',
    EMBASSY_OIDC_CLIENT_ID: 'client_123',
    EMBASSY_OIDC_CLIENT_SECRET: 'oidc-secret',
    EMBASSY_OIDC_LABEL: 'Acme',
    EMBASSY_NOTES_WORKSPACE: 'acme',
    EMBASSY_NOTES_API_KEY: API_KEY,
  };

  test('reads the plugin’s variables, naming a missing one', () => {
    expect(settingsFromEnv(ENV, connectors)?.connectors).toEqual({
      notes: { workspace: 'acme', apiKey: API_KEY },
    });
    // An empty variable counts as unset.
    const without = { ...ENV, EMBASSY_NOTES_API_KEY: '' };
    expect(() => embassyOptionsFromEnv(without, { connectors })).toThrow(
      'EMBASSY_NOTES_API_KEY is required with EMBASSY_NOTES_WORKSPACE',
    );
    // Without EMBASSY_HEADLESS they are a mistake, as the server's own are.
    expect(() =>
      embassyOptionsFromEnv(
        { EMBASSY_SECRET: SECRET, EMBASSY_NOTES_API_KEY: API_KEY },
        { connectors },
      ),
    ).toThrow('EMBASSY_NOTES_API_KEY only apply with EMBASSY_HEADLESS=1');
  });

  test('writes them into the row, sealed', async () => {
    const own = await testStorage();
    try {
      await createEmbassy({
        ...embassyOptionsFromEnv(ENV, { connectors }),
        storage: own.storage,
        platform: { fetch: outbound, fetchClientMetadata: outbound },
        connectors,
      });
      const raw = (await own.storage.system.settings.get(SETTINGS_KEY))!;
      expect(raw).not.toContain(API_KEY);
      const keyring = await Keyring.open({ secret: SECRET, settings: own.storage.system.settings });
      const opened = await new Settings(
        own.storage.system.settings,
        keyring.vault,
        undefined,
        undefined,
        new ConnectorPlugins(connectors),
      ).open(raw);
      expect(opened.connectors.notes).toEqual({
        settings: { workspace: 'acme', apiKey: API_KEY },
        project: null,
      });
    } finally {
      await own.close();
    }
  });

  test('refuses to start when settingsFromEnv was not given the plugin', async () => {
    await expect(
      createEmbassy({
        ...embassyOptionsFromEnv({
          ...ENV,
          EMBASSY_NOTES_WORKSPACE: '',
          EMBASSY_NOTES_API_KEY: '',
        }),
        storage: harness.storage,
        platform: { fetch: outbound, fetchClientMetadata: outbound },
        connectors,
      }),
    ).rejects.toThrow('the connectors notes were not given to settingsFromEnv');
  });
});
