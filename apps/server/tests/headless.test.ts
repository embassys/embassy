/**
 * Headless mode (D66): every setting from the environment. An empty database
 * starts ready, with no setup page, admin API or recovery; anyone the sign-in
 * provider verifies may join; and the server joins the federation by itself
 * once it serves a request.
 */
import { DEFAULT_LIMITS } from '../src/default-limiter.ts';
import { CENTRAL_KEYS_PATH } from '@embassys/central';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { deploymentOf, readDeployment } from '../src/headless.ts';
import { ConnectorPlugins, defaultConnectors } from '../src/connectors.ts';
import {
  createEmbassy,
  embassyOptionsFromEnv,
  settingsFromEnv,
  type Embassy,
  type EmbassyOptions,
} from '../src/index.ts';
import { Settings, SETTINGS_KEY } from '../src/settings.ts';
import { Keyring } from '@embassys/core';
import { BASE, Browser, SECRET } from './helpers.ts';

const CENTRAL = 'https://central.test';
const API_KEY = 'emb_live_headless';
const GOOGLE_ID = '1234-abc.apps.googleusercontent.com';

const ENV = {
  EMBASSY_SECRET: SECRET,
  CENTRAL_URL: CENTRAL,
  EMBASSY_HEADLESS: '1',
  EMBASSY_PUBLIC_URL: BASE,
  EMBASSY_SERVER_NAME: 'Acme',
  EMBASSY_CONTACT: 'Help@Example.com',
  EMBASSY_OIDC_ISSUER: 'https://auth.example.com',
  EMBASSY_OIDC_CLIENT_ID: 'client_123',
  EMBASSY_OIDC_CLIENT_SECRET: 'oidc-secret',
  EMBASSY_OIDC_LABEL: 'Acme',
  EMBASSY_GOOGLE_CLIENT_ID: GOOGLE_ID,
  EMBASSY_GOOGLE_CLIENT_SECRET: 'google-secret',
  EMBASSY_GOOGLE_AUTHORIZE_URL: 'https://consent.example.com/authorize',
  EMBASSY_SERVICES_OFF: 'google_docs',
  EMBASSY_WRITE_REVIEW_MINUTES: '60',
  EMBASSY_CUSTOM_CONNECTORS: 'on',
  EMBASSY_CENTRAL_NAME: 'acme',
  EMBASSY_CENTRAL_API_KEY: API_KEY,
};

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
/** What central was asked to do, and the entry it keeps. */
const registered: { method: string; body: Record<string, unknown> }[] = [];
const listed = new Set<string>();

async function central(request: Request): Promise<Response> {
  if (request.url === CENTRAL + CENTRAL_KEYS_PATH)
    return Response.json({ issuer: CENTRAL, name: 'embassys-central', keys: [] });
  if (!request.url.startsWith(`${CENTRAL}/v1/tenants`))
    return new Response('unexpected', { status: 599 });
  if (request.headers.get('authorization') !== `Bearer ${API_KEY}`)
    return Response.json({ error: 'api_key_invalid' }, { status: 401 });
  const body = (await request.json()) as Record<string, unknown>;
  registered.push({ method: request.method, body });
  // Central reads the handshake at the address it was given.
  const handshake = await embassy.app.request(`${BASE}/.well-known/embassys-tenant`);
  expect(handshake.status).toBe(200);
  const stated = (await handshake.json()) as Record<string, unknown>;
  // Where the Embassys apps sign in, as paths on this server.
  expect(stated.auth).toEqual({ mobile_start: '/auth/mobile/start', web_login: '/auth/login' });
  if (request.method === 'POST' && listed.has(String(stated.name)))
    return Response.json({ error: 'name_taken' }, { status: 409 });
  listed.add(String(stated.name));
  return Response.json(
    { name: stated.name, public_url: stated.public_url, status: 'pending', keys: stated.keys },
    { status: request.method === 'POST' ? 201 : 200 },
  );
}

function ports(): Pick<EmbassyOptions, 'storage' | 'platform'> {
  return {
    storage: harness.storage,
    platform: {
      fetch: (input, init) => central(new Request(input, init)),
      fetchClientMetadata: async () => new Response('unexpected', { status: 599 }),
      clientIp: () => 'client',
    },
  };
}

async function row() {
  const keyring = await Keyring.open({ secret: SECRET, settings: harness.storage.system.settings });
  const settings = new Settings(harness.storage.system.settings, keyring.vault);
  const raw = (await harness.storage.system.settings.get(SETTINGS_KEY))!;
  return { raw, settings: await settings.open(raw) };
}

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({ ...embassyOptionsFromEnv(ENV), ...ports() });
});
afterAll(() => harness.close());

describe('the environment', () => {
  test('headless variables need EMBASSY_HEADLESS, and problems name variables, not values', () => {
    expect(() =>
      embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET, EMBASSY_GOOGLE_CLIENT_SECRET: 'shh-value' }),
    ).toThrow('EMBASSY_GOOGLE_CLIENT_SECRET only apply with EMBASSY_HEADLESS=1');
    const { problems } = readDeployment({
      EMBASSY_HEADLESS: '1',
      EMBASSY_GOOGLE_CLIENT_ID: 'not-google',
      EMBASSY_GOOGLE_AUTHORIZE_URL: 'http://consent.example.com',
      EMBASSY_CENTRAL_NAME: 'Not A Name',
      EMBASSY_OIDC_CLIENT_SECRET: 'shh-value',
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        'EMBASSY_PUBLIC_URL is required in headless mode',
        expect.stringContaining('the sign-in provider needs EMBASSY_OIDC_ISSUER'),
        expect.stringContaining('EMBASSY_GOOGLE_CLIENT_ID'),
        'EMBASSY_GOOGLE_AUTHORIZE_URL must be an https address',
        expect.stringContaining('EMBASSY_CENTRAL_NAME'),
        expect.stringContaining('EMBASSY_CENTRAL_API_KEY'),
      ]),
    );
    expect(problems.join('\n')).not.toContain('shh-value');
    // People join with a provider, so there is no headless server without one.
    const without = readDeployment({ EMBASSY_HEADLESS: '1', EMBASSY_PUBLIC_URL: BASE });
    expect(without.problems).toEqual([
      'headless mode needs a way to sign in: EMBASSY_OIDC_ISSUER, EMBASSY_OIDC_CLIENT_ID, EMBASSY_OIDC_CLIENT_SECRET and EMBASSY_OIDC_LABEL, or EMBASSY_SIGN_IN_GOOGLE_*, or EMBASSY_SIGN_IN_APPLE_*, or EMBASSY_PASSWORD_SIGN_IN',
    ]);
  });

  test('passwords are a way to sign in (D191); they and codes need email', () => {
    const base = { EMBASSY_HEADLESS: '1', EMBASSY_PUBLIC_URL: BASE };
    const noMail = readDeployment({
      ...base,
      EMBASSY_PASSWORD_SIGN_IN: 'true',
      EMBASSY_SIGN_IN_CODES: 'true',
    });
    expect(noMail.problems).toEqual([
      'EMBASSY_PASSWORD_SIGN_IN needs email: EMBASSY_RESEND_API_KEY or EMBASSY_CENTRAL_*',
      'EMBASSY_SIGN_IN_CODES needs email: EMBASSY_RESEND_API_KEY or EMBASSY_CENTRAL_*',
    ]);
    const passwords = readDeployment({
      ...base,
      EMBASSY_PASSWORD_SIGN_IN: 'true',
      EMBASSY_SIGN_IN_CODES: 'true',
      EMBASSY_RESEND_API_KEY: 're_test',
      EMBASSY_MAIL_FROM: 'Embassy <auth@example.com>',
    });
    expect(passwords.problems).toEqual([]);
    expect(passwords.deployment).toMatchObject({ passwordSignIn: true, emailCodes: true });
  });

  test('Google or Apple alone is a way to sign in (D190), each with all its parts', () => {
    const base = { EMBASSY_HEADLESS: '1', EMBASSY_PUBLIC_URL: BASE };
    const googleOnly = readDeployment({
      ...base,
      EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID: GOOGLE_ID,
      EMBASSY_SIGN_IN_GOOGLE_CLIENT_SECRET: 'g-secret',
    });
    expect(googleOnly.problems).toEqual([]);
    expect(googleOnly.deployment).toMatchObject({
      oidc: null,
      social: {
        google: { clientId: GOOGLE_ID, clientSecret: 'g-secret', signUp: 'open' },
        apple: null,
      },
    });
    const key = '-----BEGIN PRIVATE KEY-----\\nMIGHAgEAMBMG\\n-----END PRIVATE KEY-----';
    const appleOnly = readDeployment({
      ...base,
      EMBASSY_SIGN_IN_APPLE_CLIENT_ID: 'com.example.signin',
      EMBASSY_SIGN_IN_APPLE_TEAM_ID: 'TEAM123456',
      EMBASSY_SIGN_IN_APPLE_KEY_ID: 'KEY1234567',
      // Pasted on one line, its line breaks written as \n.
      EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY: key,
    });
    expect(appleOnly.problems).toEqual([]);
    expect(appleOnly.deployment?.social.apple?.privateKey).toBe(key.replaceAll('\\n', '\n'));
    expect(appleOnly.deployment?.social.apple?.appIds).toBeUndefined();
    // The apps whose own button signs in (D250), by their bundle IDs.
    const apps = {
      ...base,
      EMBASSY_SIGN_IN_APPLE_CLIENT_ID: 'com.example.signin',
      EMBASSY_SIGN_IN_APPLE_TEAM_ID: 'TEAM123456',
      EMBASSY_SIGN_IN_APPLE_KEY_ID: 'KEY1234567',
      EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY: key,
    };
    const withApps = readDeployment({
      ...apps,
      EMBASSY_SIGN_IN_APPLE_APP_IDS: 'com.example.app, com.example.mac',
    });
    expect(withApps.deployment?.social.apple?.appIds).toEqual([
      'com.example.app',
      'com.example.mac',
    ]);
    // And in the settings the server is built from.
    expect(withApps.settings?.apple?.appIds).toEqual(['com.example.app', 'com.example.mac']);
    expect(
      readDeployment({ ...apps, EMBASSY_SIGN_IN_APPLE_APP_IDS: 'not an app' }).problems,
    ).toEqual(['EMBASSY_SIGN_IN_APPLE_*: Each app is its bundle ID, such as com.example.app.']);
    const broken = readDeployment({
      ...base,
      EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID: GOOGLE_ID,
      EMBASSY_SIGN_IN_APPLE_TEAM_ID: 'TEAM123456',
      EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY: 'shh-value',
    });
    expect(broken.problems).toEqual([
      'Google sign-in needs EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID and EMBASSY_SIGN_IN_GOOGLE_CLIENT_SECRET',
      'Sign in with Apple needs EMBASSY_SIGN_IN_APPLE_CLIENT_ID, EMBASSY_SIGN_IN_APPLE_TEAM_ID, EMBASSY_SIGN_IN_APPLE_KEY_ID and EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY',
    ]);
  });

  test('Google and Apple from the environment reach the server that is given the settings', () => {
    const key = '-----BEGIN PRIVATE KEY-----\\nMIGHAgEAMBMG\\n-----END PRIVATE KEY-----';
    const settings = settingsFromEnv({
      EMBASSY_HEADLESS: '1',
      EMBASSY_PUBLIC_URL: BASE,
      EMBASSY_SIGN_IN_GOOGLE_CLIENT_ID: GOOGLE_ID,
      EMBASSY_SIGN_IN_GOOGLE_CLIENT_SECRET: 'g-secret',
      EMBASSY_SIGN_IN_APPLE_CLIENT_ID: 'com.example.signin',
      EMBASSY_SIGN_IN_APPLE_TEAM_ID: 'TEAM123456',
      EMBASSY_SIGN_IN_APPLE_KEY_ID: 'KEY1234567',
      EMBASSY_SIGN_IN_APPLE_PRIVATE_KEY: key,
      EMBASSY_SIGN_IN_APPLE_APP_IDS: 'com.example.app',
    });
    // `createEmbassy` checks the settings again, as code would give them.
    const { social } = deploymentOf(settings!, new ConnectorPlugins(defaultConnectors()));
    expect(social.google).toMatchObject({ clientId: GOOGLE_ID, clientSecret: 'g-secret' });
    expect(social.apple).toMatchObject({
      clientId: 'com.example.signin',
      teamId: 'TEAM123456',
      appIds: ['com.example.app'],
    });
  });

  test('Public or Private and sign-up approval come from the environment, or stay (D162)', () => {
    const chosen = readDeployment({
      ...ENV,
      EMBASSY_CENTRAL_PUBLIC: 'on',
      EMBASSY_SIGNUP_APPROVAL: 'manual',
    });
    expect(chosen.deployment?.federation).toMatchObject({
      acceptsExternal: true,
      signupApproval: 'manual',
    });
    expect(readDeployment(ENV).deployment?.federation).toEqual({ name: 'acme', apiKey: API_KEY });
    expect(
      readDeployment({ ...ENV, EMBASSY_CENTRAL_PUBLIC: 'maybe', EMBASSY_SIGNUP_APPROVAL: 'often' })
        .problems,
    ).toEqual([
      'EMBASSY_CENTRAL_PUBLIC must be true or false',
      'EMBASSY_SIGNUP_APPROVAL must be auto or manual',
    ]);
  });

  test('anyone the sign-in provider verifies may join', () => {
    const { deployment, problems } = readDeployment({
      EMBASSY_HEADLESS: 'true',
      EMBASSY_PUBLIC_URL: BASE,
      EMBASSY_OIDC_ISSUER: 'https://auth.example.com',
      EMBASSY_OIDC_CLIENT_ID: 'client_123',
      EMBASSY_OIDC_CLIENT_SECRET: 'oidc-secret',
      EMBASSY_OIDC_LABEL: 'Acme',
      EMBASSY_OIDC_SCOPES: 'openid email',
    });
    expect(problems).toEqual([]);
    expect(deployment).toMatchObject({
      oidc: {
        issuer: 'https://auth.example.com',
        clientId: 'client_123',
        clientSecret: 'oidc-secret',
        label: 'Acme',
        scopes: ['openid', 'email'],
        signUp: 'open',
      },
      signInLinks: false,
    });
  });

  test('assistants register themselves only when the deployment says so', () => {
    const base = { ...ENV, EMBASSY_CENTRAL_NAME: undefined, EMBASSY_CENTRAL_API_KEY: undefined };
    expect(readDeployment(base).deployment?.assistants).toEqual({
      registration: false,
      trusted: ['claude.ai', 'chatgpt.com'],
      trustedOnly: false,
    });
    const { deployment, problems } = readDeployment({
      ...base,
      EMBASSY_ASSISTANT_REGISTRATION: '1',
      EMBASSY_TRUSTED_ASSISTANTS: 'Claude.ai, assistant.example.com',
      EMBASSY_TRUSTED_ASSISTANTS_ONLY: 'true',
    });
    expect(problems).toEqual([]);
    expect(deployment?.assistants).toEqual({
      registration: true,
      trusted: ['claude.ai', 'assistant.example.com'],
      trustedOnly: true,
    });
    expect(
      readDeployment({ ...base, EMBASSY_TRUSTED_ASSISTANTS: 'https://claude.ai/x' }).problems,
    ).toEqual(['EMBASSY_TRUSTED_ASSISTANTS must be host names separated by commas']);
    expect(
      readDeployment({
        ...base,
        EMBASSY_TRUSTED_ASSISTANTS: ',',
        EMBASSY_TRUSTED_ASSISTANTS_ONLY: '1',
      }).problems,
    ).toEqual(['EMBASSY_TRUSTED_ASSISTANTS_ONLY needs EMBASSY_TRUSTED_ASSISTANTS']);
  });

  test('turns questions between agents on with EMBASSY_AGENT_QUESTIONS, off by default (D260)', () => {
    const base = { ...ENV, EMBASSY_CENTRAL_NAME: undefined, EMBASSY_CENTRAL_API_KEY: undefined };
    expect(readDeployment(base).deployment?.agentQuestions).toBe(false);
    const on = readDeployment({ ...base, EMBASSY_AGENT_QUESTIONS: 'on' });
    expect(on.problems).toEqual([]);
    expect(on.deployment?.agentQuestions).toBe(true);
    expect(
      readDeployment({ ...base, EMBASSY_AGENT_QUESTIONS: 'off' }).deployment?.agentQuestions,
    ).toBe(false);
    expect(readDeployment({ ...base, EMBASSY_AGENT_QUESTIONS: 'maybe' }).problems).toEqual([
      'EMBASSY_AGENT_QUESTIONS must be true or false',
    ]);
  });

  test('lets tools be set to Auto with EMBASSY_AUTO_APPROVAL, off by default (D264)', () => {
    const base = { ...ENV, EMBASSY_CENTRAL_NAME: undefined, EMBASSY_CENTRAL_API_KEY: undefined };
    expect(readDeployment(base).deployment?.autoApproval).toBe(false);
    const on = readDeployment({ ...base, EMBASSY_AUTO_APPROVAL: 'true' });
    expect(on.problems).toEqual([]);
    expect(on.deployment?.autoApproval).toBe(true);
    expect(readDeployment({ ...base, EMBASSY_AUTO_APPROVAL: 'maybe' }).problems).toEqual([
      'EMBASSY_AUTO_APPROVAL must be true or false',
    ]);
  });

  test('sets the limits by EMBASSY_LIMIT_ variables, the defaults for any left out (D136)', () => {
    const base = { ...ENV, EMBASSY_CENTRAL_NAME: undefined, EMBASSY_CENTRAL_API_KEY: undefined };
    expect(readDeployment(base).deployment?.limits).toEqual(DEFAULT_LIMITS);
    const { deployment, problems } = readDeployment({
      ...base,
      EMBASSY_LIMIT_TOOL_CALLS_PER_MINUTE: '120',
      EMBASSY_LIMIT_NEW_PEOPLE_PER_DAY: '0',
      EMBASSY_LIMIT_PUSHES_PER_ASKER_PER_HOUR: '10',
    });
    expect(problems).toEqual([]);
    expect(deployment?.limits).toEqual({
      ...DEFAULT_LIMITS,
      toolCallsPerMinute: 120,
      newPeoplePerDay: 0,
      pushesPerAskerPerHour: 10,
    });
    expect(
      readDeployment({
        ...base,
        EMBASSY_LIMIT_WAITS_PER_MINUTE: 'ten',
        EMBASSY_LIMIT_GUEST_EMAILS_PER_DAY: '-1',
      }).problems,
    ).toEqual([
      'EMBASSY_LIMIT_WAITS_PER_MINUTE must be a whole number from 0 to 10000000',
      'EMBASSY_LIMIT_GUEST_EMAILS_PER_DAY must be a whole number from 0 to 10000000',
    ]);
  });

  test('custom connectors are off unless EMBASSY_CUSTOM_CONNECTORS says approved or on (D208)', () => {
    const base = { ...ENV, EMBASSY_CENTRAL_NAME: undefined, EMBASSY_CENTRAL_API_KEY: undefined };
    expect(
      readDeployment({ ...base, EMBASSY_CUSTOM_CONNECTORS: undefined }).deployment
        ?.customConnectors,
    ).toBe('off');
    expect(
      readDeployment({ ...base, EMBASSY_CUSTOM_CONNECTORS: 'approved' }).deployment
        ?.customConnectors,
    ).toBe('approved');
    expect(readDeployment({ ...base, EMBASSY_CUSTOM_CONNECTORS: 'yes' }).problems).toEqual([
      'EMBASSY_CUSTOM_CONNECTORS must be off, approved or on',
    ]);
    // Who reviews them: a headless server has no admins to (D215).
    expect(
      readDeployment({
        ...base,
        EMBASSY_CUSTOM_CONNECTOR_REVIEWERS: 'Ann@Example.com, bo@example.com',
      }).deployment?.customReviewers,
    ).toEqual(['ann@example.com', 'bo@example.com']);
    expect(
      readDeployment({ ...base, EMBASSY_CUSTOM_CONNECTOR_REVIEWERS: 'not an address' }).problems,
    ).toEqual(['EMBASSY_CUSTOM_CONNECTOR_REVIEWERS must be email addresses separated by commas']);
  });

  test('settingsFromEnv hands out the address without a trailing slash', () => {
    for (const address of [BASE, `${BASE}/`, `${BASE}//`])
      expect(settingsFromEnv({ ...ENV, EMBASSY_PUBLIC_URL: address })?.publicUrl).toBe(BASE);
    expect(settingsFromEnv({ EMBASSY_SECRET: SECRET })).toBeUndefined();
    expect(embassyOptionsFromEnv({ EMBASSY_SECRET: SECRET })).toEqual({ secret: SECRET });
  });

  test('settings written in code are checked, each problem naming the setting', async () => {
    const own = await testStorage();
    try {
      await expect(
        createEmbassy({
          secret: SECRET,
          settings: {
            publicUrl: 'http://acme.example',
            contact: 'not an address',
            oidc: {
              issuer: 'https://auth.example.com',
              clientId: 'c',
              clientSecret: '',
              label: 'A',
            },
            connectors: { google: { clientId: GOOGLE_ID }, notes: {} },
          },
          storage: own.storage,
          platform: ports().platform,
        }),
      ).rejects.toThrow(
        [
          'Invalid settings:',
          `- settings.publicUrl must be a bare HTTPS address, such as https://embassy.example.com (HTTP only on localhost)`,
          '- settings.contact must be an email address',
          '- the sign-in provider needs settings.oidc.issuer, settings.oidc.clientId, settings.oidc.clientSecret and settings.oidc.label',
          '- settings.connectors.google.clientSecret is required with settings.connectors.google.clientId',
          '- settings.connectors.notes is not a connector this server offers',
        ].join('\n'),
      );
      expect(await own.storage.system.settings.get(SETTINGS_KEY)).toBeNull();
    } finally {
      await own.close();
    }
  });

  test('settings written in code make the row the variables make', async () => {
    const own = await testStorage();
    try {
      await createEmbassy({
        secret: SECRET,
        settings: {
          publicUrl: BASE,
          serverName: 'Acme',
          contact: 'Help@Example.com',
          oidc: {
            issuer: 'https://auth.example.com',
            clientId: 'client_123',
            clientSecret: 'oidc-secret',
            label: 'Acme',
          },
          connectors: {
            google: {
              clientId: GOOGLE_ID,
              clientSecret: 'google-secret',
              authorizeUrl: 'https://consent.example.com/authorize',
            },
          },
          servicesOff: ['google_docs'],
          writeReviewMinutes: 60,
          customConnectors: 'on',
          federation: { name: 'acme', apiKey: API_KEY },
        },
        clients: { central: { url: CENTRAL, name: 'Embassys' } },
        storage: own.storage,
        platform: ports().platform,
      });
      const keyring = await Keyring.open({ secret: SECRET, settings: own.storage.system.settings });
      const raw = (await own.storage.system.settings.get(SETTINGS_KEY))!;
      const inCode = await new Settings(own.storage.system.settings, keyring.vault).open(raw);
      const fromEnv = (await row()).settings;
      expect({ ...inCode, federation: { ...inCode.federation, signingKey: '' } }).toEqual({
        ...fromEnv,
        federation: { ...fromEnv.federation, signingKey: '' },
      });
    } finally {
      await own.close();
    }
  });

  test("a deployment's own routes are told the address", async () => {
    const told: (string | null)[] = [];
    const own = await createEmbassy({
      ...embassyOptionsFromEnv({ ...ENV, EMBASSY_PUBLIC_URL: `${BASE}/` }),
      ...ports(),
      hooks: {
        routes: (app, ctx) => {
          told.push(ctx.publicUrl);
          app.get('/hello', (c) => c.text(`${ctx.publicUrl}/mcp`));
        },
      },
    });
    expect(told).toEqual([BASE]);
    expect(await (await own.app.request(`${BASE}/hello`)).text()).toBe(`${BASE}/mcp`);
  });

  test("a deployment's brand names the web app", async () => {
    const own = await createEmbassy({
      ...embassyOptionsFromEnv(ENV),
      ...ports(),
      brand: { name: 'Acme' },
    });
    const page = (await (await own.app.request(`${BASE}/app/api/sign-in`)).json()) as {
      brand?: unknown;
    };
    expect(page.brand).toEqual({ name: 'Acme' });
    const plain = (await (await embassy.app.request(`${BASE}/app/api/sign-in`)).json()) as {
      brand?: unknown;
    };
    expect(plain.brand).toBeUndefined();
  });

  test('an empty database starts with the deployment’s settings', async () => {
    const { settings } = await row();
    expect(settings).toMatchObject({
      publicUrl: BASE,
      serverName: 'Acme',
      contact: 'help@example.com',
      connectors: {
        google: {
          settings: {
            clientId: GOOGLE_ID,
            clientSecret: 'google-secret',
            authorizeUrl: 'https://consent.example.com/authorize',
          },
          project: null,
        },
      },
      servicesOff: ['google_docs'],
      writeReviewMinutes: 60,
      customConnectors: 'on',
      passwordSignIn: false,
      oidc: { issuer: 'https://auth.example.com', clientSecret: 'oidc-secret', signUp: 'open' },
      federation: { name: 'acme', apiKey: API_KEY, acceptsExternal: false },
    });
    // Secrets are sealed in the row, as the admin page's are.
    const { raw } = await row();
    expect(raw).not.toContain('google-secret');
    expect(raw).not.toContain('oidc-secret');
    expect(raw).not.toContain(API_KEY);
  });

  test('a restart with the same environment leaves the row alone; a change rewrites it', async () => {
    const before = await row();
    await createEmbassy({ ...embassyOptionsFromEnv(ENV), ...ports() });
    expect((await row()).raw).toBe(before.raw);
    const changed = await createEmbassy({
      ...embassyOptionsFromEnv({
        ...ENV,
        EMBASSY_SERVER_NAME: 'Acme Inc',
        EMBASSY_SERVICES_OFF: '',
      }),
      ...ports(),
    });
    const after = await row();
    expect(after.settings).toMatchObject({ serverName: 'Acme Inc', servicesOff: [] });
    // The federation keeps the key it signs with while its name stays.
    expect(after.settings.federation!.signingKey).toBe(before.settings.federation!.signingKey);
    embassy = await createEmbassy({ ...embassyOptionsFromEnv(ENV), ...ports() });
    expect(changed).toBeDefined();
  });
});

describe('without a setup page', () => {
  test('the app signs in, and setup is refused', async () => {
    const page = (await (await embassy.app.request(`${BASE}/app/api/sign-in`)).json()) as {
      setup?: boolean;
      recover?: boolean;
    };
    expect(page.setup).toBeFalsy();
    // The login page doesn't offer recovery it can't give.
    expect(page.recover).toBe(false);
    const browser = new Browser(() => embassy.app);
    const setup = await browser.json('/setup', {
      secret: SECRET,
      publicUrl: BASE,
      name: 'Eve',
      email: 'eve@example.com',
      password: 'eve-password-1234',
    });
    expect(setup.status).toBe(404);
  });

  test('there is no admin API and no recovery with the deploy secret', async () => {
    const browser = new Browser(() => embassy.app);
    expect((await browser.request('/v1/admin')).status).toBe(404);
    for (const [path, body] of [
      ['/v1/admin/invites', { email: 'max@example.com', role: 'member' }],
      ['/v1/admin/server', { serverName: 'Mine', publicUrl: BASE }],
      ['/v1/admin/sign-in/passwords/on', {}],
      ['/recover', { secret: SECRET, email: 'ada@example.com' }],
    ] as const) {
      const refused = await browser.json(path, body);
      expect(refused.status, path).toBe(404);
      expect(await refused.json()).toMatchObject({ reason: 'set_by_deployment' });
    }
    expect((await row()).settings).toMatchObject({ serverName: 'Acme', passwordSignIn: false });
  });
});

describe('the federation', () => {
  test('the server registers itself once it serves a request, and only once', async () => {
    // Nothing until a request: central reads the server while registering it.
    const fresh = await createEmbassy({ ...embassyOptionsFromEnv(ENV), ...ports() });
    embassy = fresh;
    registered.length = 0;
    await fresh.idle();
    expect(registered).toEqual([]);
    await fresh.app.request(`${BASE}/v1/me`);
    await fresh.idle();
    // The name is this server's already, so central reads it again.
    expect(registered.map((r) => r.method)).toEqual(['POST', 'PATCH']);
    expect(registered[0]!.body).toMatchObject({ name: 'acme', public_url: BASE });
    await fresh.app.request(`${BASE}/v1/me`);
    await fresh.idle();
    expect(registered).toHaveLength(2);
  });
});
