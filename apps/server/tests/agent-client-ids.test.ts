/**
 * Client IDs registered for agents that ask for one (D265): the deployment
 * names them in `EMBASSY_AGENT_CLIENT_IDS`, and `/app/api/setup` lists each
 * with its client's name, for the web app's Connect an agent card.
 */
import { Keyring } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { readDeployment } from '../src/headless.ts';
import { createEmbassy } from '../src/index.ts';
import { Settings, SETTINGS_KEY, type ServerSettings } from '../src/settings.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const HEADLESS = {
  EMBASSY_HEADLESS: '1',
  EMBASSY_PUBLIC_URL: BASE,
  EMBASSY_OIDC_ISSUER: 'https://auth.example.com',
  EMBASSY_OIDC_CLIENT_ID: 'client_123',
  EMBASSY_OIDC_CLIENT_SECRET: 'oidc-secret',
  EMBASSY_OIDC_LABEL: 'Acme',
};

describe('EMBASSY_AGENT_CLIENT_IDS', () => {
  test('names none by default', () => {
    expect(readDeployment(HEADLESS).deployment?.agentClientIds).toEqual([]);
  });

  test('takes client IDs separated by commas, each once, in order', () => {
    const read = readDeployment({
      ...HEADLESS,
      EMBASSY_AGENT_CLIENT_IDS:
        ' agent-client-1 , https://agent.example/client.json,agent-client-1 ',
    });
    expect(read.problems).toEqual([]);
    expect(read.deployment?.agentClientIds).toEqual([
      'agent-client-1',
      'https://agent.example/client.json',
    ]);
  });

  test('refuses spaces inside an ID, long IDs and more than ten', () => {
    const problem = 'EMBASSY_AGENT_CLIENT_IDS must be at most 10 client IDs separated by commas';
    for (const value of [
      'one two',
      'x'.repeat(256),
      Array.from({ length: 11 }, (_, i) => `c${i}`).join(','),
    ])
      expect(readDeployment({ ...HEADLESS, EMBASSY_AGENT_CLIENT_IDS: value }).problems).toEqual([
        problem,
      ]);
  });
});

describe('/app/api/setup', () => {
  let harness: Awaited<ReturnType<typeof testStorage>>;
  let app: Hono;
  const admin = new Browser(() => app);

  /** Sets the deployment's client IDs in the settings row, as a deploy writes them. */
  async function name(ids: string[]) {
    const { vault } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    const settings = new Settings(harness.storage.system.settings, vault);
    const raw = (await harness.storage.system.settings.get(SETTINGS_KEY))!;
    await settings.update(
      { raw, settings: await settings.open(raw) },
      (current: ServerSettings) => ({
        ...current,
        agentClientIds: ids,
      }),
    );
  }

  /** Registers a client as an agent does with dynamic registration; its client ID. */
  async function register(clientName: string | undefined): Promise<string> {
    const registered = await app.request(`${BASE}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(clientName ? { client_name: clientName } : {}),
        redirect_uris: ['https://agent.example/oauth/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    expect(registered.status).toBe(201);
    return ((await registered.json()) as { client_id: string }).client_id;
  }

  beforeAll(async () => {
    harness = await testStorage();
    ({ app } = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: {
        fetch: async () => new Response('unexpected', { status: 599 }),
        fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      },
    }));
    await setUp(admin);
    expect((await admin.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
  });
  afterAll(() => harness.close());

  test('lists none until the deployment names some', async () => {
    expect(await (await admin.request('/app/api/setup')).json()).toMatchObject({
      agent_clients: [],
    });
  });

  test('lists each named client with its name, in order, leaving out IDs no client has', async () => {
    const notebook = await register('  Notebook agent ');
    const unnamed = await register(undefined);
    await name([unnamed, 'no-such-client', notebook]);
    const setup = (await (await admin.request('/app/api/setup')).json()) as Record<string, unknown>;
    expect(setup.agent_clients).toEqual([
      { client_id: unnamed, name: null },
      { client_id: notebook, name: 'Notebook agent' },
    ]);
  });
});
