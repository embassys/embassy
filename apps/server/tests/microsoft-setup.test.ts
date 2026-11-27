/**
 * The Microsoft setup guide's API, behind the app's guide page: its values,
 * saving the app, and connecting and checking the admin's own account, with
 * the errors Microsoft gives when a step was missed.
 */
import type { GuideData } from '@embassys/contracts';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const CLIENT_ID = '11111111-2222-3333-4444-555555555555';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
/** What the fake Microsoft answers; tests change it. */
const microsoft = { token: 'ok' as 'ok' | 'bad_secret' };
/** The forms posted to the token endpoint. */
const tokenForms: URLSearchParams[] = [];

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
    const form = new URLSearchParams(init?.body as string);
    tokenForms.push(form);
    if (microsoft.token === 'bad_secret')
      return Response.json(
        { error: 'invalid_client', error_codes: [7000215], error_description: 'AADSTS7000215' },
        { status: 401 },
      );
    expect(form.get('client_secret')).toBe('microsoft-secret');
    return Response.json({
      access_token: 'eyJ.admin',
      refresh_token: 'M.admin',
      expires_in: 3600,
      scope: 'Calendars.ReadWrite Mail.Read Mail.Send openid email User.Read',
    });
  }
  if (url.href.startsWith('https://graph.microsoft.com/v1.0/me?'))
    return Response.json({ id: 'ms-admin', mail: 'ada@outlook.com' });
  if (url.pathname === '/v1.0/me/calendar/calendarView') return Response.json({ value: [] });
  return new Response('unexpected', { status: 599 });
}

const admin = new Browser(() => app);

async function guide(): Promise<GuideData> {
  const response = await admin.request('/v1/admin/connectors/microsoft');
  expect(response.status).toBe(200);
  return (await response.json()) as GuideData;
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  }));
  await setUp(admin);
});
afterAll(() => harness.close());

/** Starts a connect from the wizard as its page does, and comes back from Microsoft with a code. */
async function connectFromWizard(): Promise<string> {
  const start = await admin.json('/v1/connections/microsoft/start', { return: 'setup' });
  expect(start.status).toBe(200);
  const { authorization_url: url } = (await start.json()) as { authorization_url: string };
  expect(url.startsWith('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?')).toBe(
    true,
  );
  const state = new URL(url).searchParams.get('state')!;
  const back = await admin.request(`/v1/connections/microsoft/callback?state=${state}&code=c`);
  expect(back.status).toBe(302);
  return back.headers.get('location')!;
}

describe('the Microsoft guide', () => {
  test('gives the redirect address and the permissions to add, and asks for the app', async () => {
    const data = await guide();
    const values = data.steps.flatMap((each) => each.copy.map((item) => item.value));
    expect(values).toContain(`${BASE}/v1/connections/microsoft/callback`);
    expect(values).toEqual(
      expect.arrayContaining(['Calendars.ReadWrite', 'Mail.Read', 'Mail.Send', 'User.Read']),
    );
    expect(data.fields.map((field) => field.name)).toEqual([
      'clientId',
      'clientSecret',
      'clientSecretExpires',
      'tenant',
    ]);
    expect(data.saved).toBe(false);
  });

  test('a client ID that is not a GUID points at the register step', async () => {
    const page = await admin.json('/v1/admin/connectors/microsoft', {
      clientId: 'nope',
      clientSecret: 'x',
    });
    expect(page.status).toBe(400);
    expect(await page.json()).toMatchObject({ details: { redo: 'register' } });
  });

  test('saves the app without ever sending the secret back', async () => {
    const saved = await admin.json('/v1/admin/connectors/microsoft', {
      clientId: CLIENT_ID,
      clientSecret: 'microsoft-secret',
    });
    expect(saved.status).toBe(200);
    const data = await guide();
    expect(data.saved).toBe(true);
    expect(JSON.stringify(data)).not.toContain('microsoft-secret');
  });

  test("keeps the day the secret expires, for the admin page's warning (R18)", async () => {
    const refused = await admin.json('/v1/admin/connectors/microsoft', {
      clientId: CLIENT_ID,
      clientSecretExpires: '18 May 2028',
    });
    expect(refused.status).toBe(400);
    const saved = await admin.json('/v1/admin/connectors/microsoft', {
      clientId: CLIENT_ID,
      clientSecretExpires: '2028-05-18',
    });
    expect(saved.status).toBe(200);
    const data = (await (await admin.request('/v1/admin')).json()) as {
      connectors: { id: string; expires: unknown }[];
    };
    expect(data.connectors.find((c) => c.id === 'microsoft')?.expires).toEqual({
      what: 'client secret',
      on: '2028-05-18',
    });
    expect((await guide()).fields.find((f) => f.name === 'clientSecretExpires')?.value).toBe(
      '2028-05-18',
    );
  });

  test('a refused secret sends the admin back to the secret step', async () => {
    microsoft.token = 'bad_secret';
    const location = await connectFromWizard();
    microsoft.token = 'ok';
    expect(location).toContain('/app/admin/microsoft?error=');
    expect(location).toContain('redo=secret');
  });

  test('connecting comes back to the guide, and the check reads the calendar', async () => {
    const location = await connectFromWizard();
    expect(location).toContain('/app/admin/microsoft?connected=');
    expect((await guide()).connected).toBe(1);
    const checked = await admin.json('/v1/admin/connectors/microsoft/check', {});
    expect(checked.status).toBe(200);
    const code = tokenForms.at(-1)!;
    expect(code.get('grant_type')).toBe('authorization_code');
    expect(code.get('code_verifier')).toBeTruthy();
  });

  test("disconnecting names Microsoft's pages for removing the app, which it cannot revoke (S40)", async () => {
    const listed = await admin.request('/v1/connections');
    const services = ((await listed.json()) as { id: string; connector_slug: string }[]).filter(
      (item) => item.connector_slug.startsWith('microsoft_'),
    );
    expect(services).toHaveLength(2);
    // Each service of the sign-in in turn, as the web app does; the last ends the account.
    let body: Record<string, unknown> = {};
    for (const service of services) {
      const response = await admin.request(`/v1/connections/${service.id}`, { method: 'DELETE' });
      expect(response.status).toBe(200);
      body = (await response.json()) as Record<string, unknown>;
    }
    expect(body.provider_revoked).toBe(false);
    expect(body.provider_access_pages).toEqual([
      { label: 'a personal account', url: 'https://account.live.com/consent/Manage' },
      { label: 'a work or school account', url: 'https://myapps.microsoft.com' },
    ]);
  });
});
