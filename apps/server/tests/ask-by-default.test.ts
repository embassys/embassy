/**
 * Every tool asks until the person allows it (D289): a newly connected
 * account's reads and writes ask, and a server's first start after D289
 * keeps the reads on accounts connected before Allowed for all agents,
 * leaving every setting already made as it was.
 */
import { Keyring } from '@embassys/core';
import { people } from '@embassys/people';
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let ownerId: string;

type ToolOut = { id: string; effect: string; state: string; default: boolean };

const start = async () => {
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: {
      fetch: () => Promise.reject(new Error('no network in this test')),
      fetchClientMetadata: () => Promise.reject(new Error('no network in this test')),
    },
  }));
};

/** Saves a Google account of the owner's, as connecting it would; its label. */
async function connect(subject: string): Promise<string> {
  const { vault } = await Keyring.open({
    secret: SECRET,
    settings: harness.storage.system.settings,
  });
  const label = `${subject}@${people.ada.email.split('@')[1]}`;
  await harness.storage.system.connections.save({
    ownerId: idOf('user', ownerId),
    connector: 'google',
    subject,
    label,
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    accessToken: await vault.seal('ya29.test', `access:${ownerId}:google:${subject}`),
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return label;
}

/** The calendar tools on one of the owner's accounts, by its label, as the apps see them. */
async function tools(label: string): Promise<ToolOut[]> {
  const listed = (await (await owner.request('/v1/connections')).json()) as {
    id: string;
    connector_slug: string;
    external_account_label: string;
    tools: ToolOut[];
  }[];
  return listed.find(
    (c) => c.external_account_label === label && c.connector_slug === 'google_calendar',
  )!.tools;
}

/** The address a tool of the account's calendar is set at. */
async function toolPath(label: string, tool: string): Promise<string> {
  const listed = (await (await owner.request('/v1/connections')).json()) as {
    id: string;
    connector_slug: string;
    external_account_label: string;
  }[];
  const { id } = listed.find(
    (c) => c.external_account_label === label && c.connector_slug === 'google_calendar',
  )!;
  return `/v1/connections/${id}/tools/${encodeURIComponent(tool)}`;
}

beforeAll(async () => {
  harness = await testStorage();
  await start();
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
  // Google is offered once the admin adds the server's client.
  const google = await owner.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(google.status).toBe(200);
});
afterAll(() => harness.close());

test('an account connected now asks for every tool, reads included', async () => {
  const id = await connect('new');
  const all = await tools(id);
  expect(all.map((t) => t.effect)).toEqual(expect.arrayContaining(['read', 'write']));
  for (const tool of all) expect(tool).toMatchObject({ state: 'ask', default: true });
});

test("the first start after D289 keeps an earlier account's reads Allowed, and nothing set changes", async () => {
  const earlier = await connect('earlier');
  const read = (await tools(earlier)).find((t) => t.id === 'calendar.events')!;
  const details = (await tools(earlier)).find((t) => t.id === 'calendar.events:details')!;
  // The person had blocked one read before; it stays blocked.
  const blocked = await owner.request(await toolPath(earlier, details.id), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'blocked' }),
  });
  expect(blocked.status).toBe(200);
  // A server from before D289: it has not kept the reads yet.
  await (
    harness.db as unknown as { $client: { query(q: string, p: unknown[]): Promise<unknown> } }
  ).$client.query('delete from settings where key = $1', ['reads-kept-at']);
  await start();
  const after = await tools(earlier);
  expect(after.find((t) => t.id === read.id)).toMatchObject({ state: 'allowed', default: false });
  expect(after.find((t) => t.id === details.id)).toMatchObject({ state: 'blocked' });
  for (const write of after.filter((t) => t.effect === 'write'))
    expect(write).toMatchObject({ state: 'ask', default: true });
  // It runs once: an account connected after it asks, even on the next start.
  const later = await connect('later');
  await start();
  for (const tool of await tools(later))
    expect(tool).toMatchObject({ state: 'ask', default: true });
});
