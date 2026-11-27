/**
 * Google CASA AL1 test cases a headless server answers (D66), as Embassys'
 * production runs: no default credentials (1.2.1), since there is no setup
 * page, admin API or recovery with the deploy secret, and so no admin
 * interface to need a second factor (3.3.1). See docs/casa.md.
 */
import { RESEND_ENDPOINT } from '@embassys/mail';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, embassyOptionsFromEnv, type Embassy } from '../../src/index.ts';
import { BASE, Browser, SECRET } from '../helpers.ts';

const ENV = {
  EMBASSY_SECRET: SECRET,
  EMBASSY_HEADLESS: '1',
  EMBASSY_PUBLIC_URL: BASE,
  EMBASSY_SERVER_NAME: 'Acme',
  EMBASSY_PASSWORD_SIGN_IN: 'true',
  EMBASSY_SIGN_IN_CODES: 'true',
  EMBASSY_RESEND_API_KEY: 're_test',
  EMBASSY_MAIL_FROM: 'Embassy <auth@example.com>',
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
const emails: { to: string[]; text: string }[] = [];
/** Someone who joined with an emailed code, as anyone may on a headless server. */
const nora = new Browser(() => embassy.app);

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === RESEND_ENDPOINT) {
    emails.push(JSON.parse(init?.body as string) as (typeof emails)[number]);
    return Response.json({ id: `m${emails.length}` });
  }
  return new Response('unexpected', { status: 599 });
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    ...embassyOptionsFromEnv(ENV),
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
  });
  const sent = await nora.json('/api/auth/email-otp/send-verification-otp', {
    email: 'nora@example.com',
    type: 'sign-in',
  });
  expect(sent.status).toBe(200);
  const code = emails.at(-1)!.text.match(/^([2-9A-HJKMNP-Z]{8})$/m)![1];
  const signedIn = await nora.json('/api/auth/sign-in/email-otp', {
    email: 'nora@example.com',
    otp: code,
  });
  expect(signedIn.status).toBe(200);
});
afterAll(() => harness.close());

describe('CASA 1.2.1 no default credentials', () => {
  test('there is no setup page to make an account with the deploy secret', async () => {
    const setup = await new Browser(() => embassy.app).json('/setup', {
      secret: SECRET,
      publicUrl: BASE,
      name: 'Eve',
      email: 'eve@example.com',
      password: 'eve-password-1234',
    });
    expect(setup.status, 'CASA 1.2.1: POST /setup on a headless server').toBe(404);
    expect(await harness.storage.accounts.byEmail('eve@example.com')).toBeNull();
    const page = (await (await embassy.app.request(`${BASE}/app/api/sign-in`)).json()) as {
      setup?: boolean;
      recover?: boolean;
    };
    expect(page.setup, 'CASA 1.2.1: the sign-in page offers no setup').toBeFalsy();
    expect(page.recover, 'CASA 1.2.1: the sign-in page offers no recovery').toBe(false);
  });

  test('there is no admin API', async () => {
    const stranger = new Browser(() => embassy.app);
    for (const [path, body] of [
      ['/v1/admin/invites', { email: 'max@example.com', role: 'admin' }],
      ['/v1/admin/server', { serverName: 'Mine', publicUrl: BASE }],
    ] as const) {
      const refused = await stranger.json(path, body);
      expect(refused.status, `CASA 1.2.1: ${path}`).toBe(404);
      expect(await refused.json()).toMatchObject({ reason: 'set_by_deployment' });
    }
  });

  test('there is no recovery with the deploy secret', async () => {
    const refused = await new Browser(() => embassy.app).json('/recover', {
      secret: SECRET,
      email: 'nora@example.com',
    });
    expect(refused.status, 'CASA 1.2.1: POST /recover on a headless server').toBe(404);
    expect(await refused.json()).toMatchObject({ reason: 'set_by_deployment' });
    expect(await harness.storage.accounts.byEmail('nora@example.com')).toMatchObject({
      role: 'member',
    });
  });
});

describe('CASA 3.3.1 no admin interface without MFA', () => {
  test('signed in, /v1/admin and everything under it answers 404 set_by_deployment', async () => {
    expect((await nora.request('/v1/me')).status).toBe(200);
    for (const path of ['/v1/admin', '/v1/admin/people', '/v1/admin/settings']) {
      const refused = await nora.request(path);
      expect(refused.status, `CASA 3.3.1: GET ${path} signed in`).toBe(404);
      expect(await refused.json()).toMatchObject({
        error: 'not_found',
        reason: 'set_by_deployment',
      });
    }
  });
});
