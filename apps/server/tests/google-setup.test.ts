/**
 * The Google setup guide's API, behind the app's guide page: its links and
 * values, saving the client with its project, and connecting and checking the
 * admin's own account, with the errors Google gives when a step was missed.
 */
import { idOf } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import type { GuideData } from '@embassys/contracts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
/** What the fake Google answers; tests change it. */
const google = { token: 'ok' as 'ok' | 'invalid_client', calendar: 'ok' as 'ok' | 'disabled' };

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === 'https://oauth2.googleapis.com/token') {
    if (google.token === 'invalid_client')
      return Response.json({ error: 'invalid_client' }, { status: 401 });
    expect(new URLSearchParams(init?.body as string).get('client_secret')).toBe('google-secret');
    return Response.json({
      access_token: 'ya29.admin',
      refresh_token: '1//admin',
      expires_in: 3600,
      scope: 'openid email https://www.googleapis.com/auth/calendar.readonly',
    });
  }
  if (url.hostname === 'openidconnect.googleapis.com')
    return Response.json({ sub: 'g-admin', email: 'ada@gmail.com' });
  if (url.hostname === 'www.googleapis.com') {
    if (google.calendar === 'disabled')
      return Response.json(
        {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            errors: [{ reason: 'accessNotConfigured' }],
            details: [{ reason: 'SERVICE_DISABLED' }],
          },
        },
        { status: 403 },
      );
    return Response.json({ items: [] });
  }
  return new Response('unexpected', { status: 599 });
}

const admin = new Browser(() => app);

async function guide(): Promise<GuideData> {
  const response = await admin.request('/v1/admin/connectors/google');
  expect(response.status).toBe(200);
  return (await response.json()) as GuideData;
}

function step(data: GuideData, id: string) {
  const found = data.steps.find((each) => each.id === id);
  if (!found) throw new Error(`no step ${id}`);
  return found;
}

/** Every value the guide offers to copy. */
const copies = (data: GuideData) =>
  data.steps.flatMap((each) => [
    ...each.copy.map((item) => item.value),
    ...(each.command ? [each.command] : []),
  ]);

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

/**
 * Starts a connect from the wizard as its page does, asking for the address with
 * JSON (a form couldn't be redirected to Google under the app's CSP), and comes
 * back from Google with a code.
 */
async function connectFromWizard(): Promise<string> {
  const start = await admin.json('/v1/connections/google/start', { return: 'setup' });
  expect(start.status).toBe(200);
  const { authorization_url: url } = (await start.json()) as { authorization_url: string };
  expect(url.startsWith('https://accounts.google.com/')).toBe(true);
  const state = new URL(url).searchParams.get('state')!;
  const back = await admin.request(`/v1/connections/google/callback?state=${state}&code=c`);
  expect(back.status).toBe(302);
  return back.headers.get('location')!;
}

describe('the guide', () => {
  test('is for admins, and is listed on the admin page', async () => {
    const data = (await (await admin.request('/v1/admin')).json()) as {
      connectors: { id: string; saved: unknown }[];
    };
    expect(data.connectors).toEqual([
      {
        id: 'google',
        displayName: 'Google',
        noun: 'client',
        saved: null,
        brokered: false,
        services: [
          { slug: 'google_calendar', name: 'Google Calendar', on: true },
          { slug: 'google_gmail', name: 'Gmail', on: true },
          { slug: 'google_docs', name: 'Google Docs', on: true },
        ],
        expires: null,
      },
      {
        id: 'microsoft',
        displayName: 'Microsoft',
        noun: 'app',
        saved: null,
        brokered: false,
        services: [
          { slug: 'microsoft_outlook_calendar', name: 'Outlook Calendar', on: true },
          { slug: 'microsoft_outlook', name: 'Outlook', on: true },
        ],
        expires: null,
      },
      {
        id: 'todoist',
        displayName: 'Todoist',
        noun: 'app',
        saved: null,
        brokered: false,
        services: [{ slug: 'todoist', name: 'Todoist', on: true }],
        expires: null,
      },
    ]);
    const visitor = new Browser(() => app);
    expect((await visitor.request('/v1/admin/connectors/google')).status).toBe(401);
    expect((await admin.request('/v1/admin/connectors/nothing')).status).toBe(404);
    expect((await admin.request('/admin/connectors/google')).headers.get('location')).toBe(
      '/app/admin/google',
    );
  });

  test('gives each step its link, values and command, and suggests a project', async () => {
    const data = await guide();
    expect(data.project).toMatchObject({ saved: false });
    expect(data.project?.value).toMatch(/^embassy-[a-z0-9]{6}$/);
    // The page fills in the project the admin picks.
    expect(step(data, 'client').link?.url).toBe(
      'https://console.cloud.google.com/auth/clients/create?project={project}',
    );
    // The project is made on the console's New Project page, with its ID to paste, and one
    // page turns on all four APIs in it.
    expect(step(data, 'project').link?.url).toBe('https://console.cloud.google.com/projectcreate');
    expect(step(data, 'apis').link?.url).toBe(
      'https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com,gmail.googleapis.com,docs.googleapis.com,drive.googleapis.com&project={project}',
    );
    const values = copies(data);
    expect(values).toContain('{project}');
    expect(values).toContain(`${BASE}/v1/connections/google/callback`);
    expect(values).toContain('admin@example.com');
    expect(values).toContain(`${BASE}/privacy`);
    expect(values).toContain(`${BASE}/terms`);
    const ids = data.steps.map((each) => each.id);
    expect(ids.at(-1)).toBe('test-users');
    expect(step(data, 'test-users').link?.url).toBe(
      'https://console.cloud.google.com/auth/audience?project={project}',
    );
    expect(JSON.stringify(data.steps)).toContain('redirect_uri_mismatch');
    // No client yet, so nothing to check; the form asks for the client ID and secret.
    expect(data.saved).toBe(false);
    expect(data.noun).toBe('client');
    expect(data.fields).toEqual([
      { name: 'clientId', label: 'Client ID', secret: false, value: null },
      { name: 'clientSecret', label: 'Client secret', secret: true, value: null },
    ]);
  });

  test('its pictures are served', async () => {
    const data = await guide();
    // The address carries the picture's fingerprint, so a retaken screenshot gets a new one.
    expect(step(data, 'client').picture?.url).toMatch(
      /^\/setup-pictures\/google\/client\?v=[0-9a-z]+$/,
    );
    expect(step(data, 'project').picture?.url).not.toBe(
      step(data, 'client').picture?.url.replace('/client', '/project'),
    );
    const picture = await admin.request(step(data, 'client').picture!.url);
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/webp');
  });

  test('an unknown picture is not found', async () => {
    expect((await admin.request('/setup-pictures/google/nothing')).status).toBe(404);
  });
});

describe('saving and checking', () => {
  test('a wrong client ID points at the client step', async () => {
    const page = await admin.json('/v1/admin/connectors/google', {
      clientId: 'nope',
      clientSecret: 'x',
    });
    expect(page.status).toBe(400);
    expect(await page.json()).toMatchObject({
      message: expect.stringContaining('must end in .apps.googleusercontent.com'),
      details: { redo: 'client' },
    });
  });

  test('saves the client with its project, then the links stay in that project', async () => {
    const saved = await admin.json('/v1/admin/connectors/google', {
      clientId: '123-abc.apps.googleusercontent.com',
      clientSecret: 'google-secret',
      project: 'embassy-family1',
    });
    expect(saved.status).toBe(200);
    const data = await guide();
    expect(data.project).toMatchObject({ value: 'embassy-family1', saved: true });
    expect(data.saved).toBe(true);
    // The secret is never sent back.
    expect(data.fields.map((field) => field.value)).toEqual([
      '123-abc.apps.googleusercontent.com',
      null,
    ]);
    expect(JSON.stringify(data)).not.toContain('google-secret');
    const listing = (await (await admin.request('/v1/admin')).json()) as {
      connectors: { saved: unknown }[];
    };
    expect(listing.connectors[0]!.saved).toEqual([
      { label: 'Client ID', value: '123-abc.apps.googleusercontent.com' },
    ]);
    expect(data.connected).toBe(0);
  });

  test('a refused client secret sends the admin back to the client step', async () => {
    google.token = 'invalid_client';
    const location = await connectFromWizard();
    google.token = 'ok';
    expect(location).toContain('/app/admin/google?error=');
    expect(location).toContain('redo=client');
    expect(decodeURIComponent(location)).toContain('did not accept the client ID or secret');
  });

  test('connecting comes back to the guide, and the check reads the calendar', async () => {
    const location = await connectFromWizard();
    expect(location).toContain('/app/admin/google?connected=');
    expect((await guide()).connected).toBe(1);
    const checked = await admin.json('/v1/admin/connectors/google/check', {});
    expect(await checked.json()).toMatchObject({
      notice: expect.stringContaining('Google works.'),
    });
    const me = (await (await admin.request('/v1/me')).json()) as { id: string };
    const [entry] = await harness.storage.system.accessLog.list(idOf('user', me.id), { limit: 1 });
    expect(entry).toMatchObject({ actor: 'setup-check', outcome: 'ok' });
  });

  test('a check against a project without the Calendar API points at the APIs step', async () => {
    google.calendar = 'disabled';
    const checked = await admin.json('/v1/admin/connectors/google/check', {});
    google.calendar = 'ok';
    expect(checked.status).toBe(400);
    expect(await checked.json()).toMatchObject({
      message: 'The Google Calendar API is not on in this project yet.',
      details: { redo: 'apis' },
    });
  });

  test('connecting outside the guide goes to the app, or says why it failed', async () => {
    const start = await admin.form('/v1/connections/google/start', {});
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const back = await admin.request(`/v1/connections/google/callback?state=${state}&code=c`);
    expect(back.headers.get('location')).toBe('/app/connections');
    const cancelled = await admin.request('/v1/connections/google/callback');
    expect(cancelled.status).toBe(400);
    expect(await cancelled.text()).toContain('Connecting was cancelled.');
  });
});
