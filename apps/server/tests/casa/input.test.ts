/**
 * Google CASA AL1, input handling (5.1.1 to 5.2.1): what the product passed
 * with, pinned so a change that undoes it fails here naming the test case.
 * Requests are read through strict schemas, every redirect target from a
 * request is checked, the pages' Content Security Policy allows no eval and
 * no inline script but its nonce, server pages escape, webhooks and metadata
 * documents go only to public HTTPS addresses, no XML is read, SQL takes
 * values as parameters, files come only from the build, and request bodies
 * are capped.
 */
import { idOf } from '@embassys/storage';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { platformFetchClientMetadata } from '@embassys/auth';
import { Keyring } from '@embassys/core';
import { STYLESHEET } from '@embassys/design';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { postgresDialect } from '../../../../packages/storage-sql/src/dialect.ts';
import { publicLookup } from '../../../../packages/runtime-node/src/webhook.ts';
import { MAX_API_BODY, MAX_BODY } from '../../src/body-limit.ts';
import { resolveClients } from '../../src/clients.ts';
import { createEmbassy, type Embassy } from '../../src/index.ts';
import { escape, messagePage } from '../../src/pages.ts';
import {
  callbackUrl,
  fetchWebhook,
  isPublicAddress,
  MAX_RESPONSE_BYTES,
  TIMEOUT_MS,
} from '../../src/webhooks.ts';
import { assistantToken, BASE, Browser, SECRET, setUp, toolCall } from '../helpers.ts';

const CLIENT = 'https://client.example/oauth/metadata.json';
const CALLBACK = 'https://client.example/callback';
const INVOICE = 'pretend pdf bytes';
const XSS = '<script>alert(1)</script>';

let harness: Awaited<ReturnType<typeof testStorage>>;
let embassy: Embassy;
let app: Hono;
/** What the deployment's `onSignOut` hook answers. */
let signOutAnswer: string | null = null;

const base64url = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_');

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === CLIENT)
    return Response.json({
      client_id: CLIENT,
      client_name: 'Example Agent',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  if (url.hostname === 'gmail.googleapis.com') {
    if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'm1' }] });
    if (url.pathname.endsWith('/attachments/a-1'))
      return Response.json({ size: INVOICE.length, data: base64url(INVOICE) });
    if (url.pathname.endsWith('/messages/m1'))
      return Response.json({
        id: 'm1',
        threadId: 't-1',
        snippet: 'Your invoice',
        internalDate: String(Date.parse('2026-10-19T09:00:00Z')),
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: 'billing@example.com' },
            { name: 'Subject', value: 'Invoice' },
          ],
          parts: [
            { mimeType: 'text/plain', body: { data: base64url('Hello') } },
            {
              mimeType: 'text/html',
              filename: 'invoice.html',
              body: { attachmentId: 'a-1', size: INVOICE.length },
            },
          ],
        },
      });
  }
  return new Response('unexpected', { status: 599 });
}

const owner = new Browser(() => app);

beforeAll(async () => {
  harness = await testStorage();
  embassy = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: outbound, fetchClientMetadata: outbound },
    timing: { requestWaitMs: 0 },
    hooks: { onSignOut: async () => signOutAnswer },
  });
  app = embassy.app;
  await setUp(owner);
  const saved = await owner.json('/v1/admin/connectors/google', {
    clientId: 'test.apps.googleusercontent.com',
    clientSecret: 'google-secret',
  });
  expect(saved.status).toBe(200);
});
afterAll(() => harness.close());

const startConnect = (body: Record<string, unknown>) =>
  owner.json('/v1/connections/start', {
    connector_slug: 'google_gmail',
    redirect_uri: `${BASE}/app/connections/callback`,
    ...body,
  });

/** Where `/auth/login` sends a browser asked to come back to `query`. */
async function loginRedirect(query: string): Promise<string> {
  return (await new Browser(() => app).request(`/auth/login?${query}`)).headers.get('location')!;
}

/** A page the server renders itself: a connection's callback without its state. */
const serverPage = () => owner.request('/v1/connections/google/callback');

function serverPagesEscape() {
  expect(escape(XSS)).toBe('&#60;script&#62;alert(1)&#60;/script&#62;');
  expect(escape(`"'&`)).toBe('&#34;&#39;&#38;');
  const page = messagePage(
    XSS,
    `<img src=x onerror=alert(1)>`,
    { name: 'Embassy' } as never,
    false,
  );
  expect(page.html, 'server pages escape every value').not.toContain(XSS);
  expect(page.html).not.toContain('<img src=x');
  expect(page.html).toContain('&#60;script&#62;');
}

describe('CASA 5.1.1 HTTP parameter pollution', () => {
  test('a body with an unknown field is refused by its strict schema', async () => {
    const response = await startConnect({ role: 'admin' });
    expect(response.status, 'CASA 5.1.1: unknown field refused').toBe(422);
    expect(await response.json()).toMatchObject({ reason: 'schema_validation_failed' });
  });

  test('a duplicated query parameter cannot change a check', async () => {
    for (const query of [
      'return_to=/app/home&return_to=https://evil.example/x',
      'return_to=https://evil.example/x&return_to=/app/home',
    ]) {
      const location = await loginRedirect(query);
      expect(location, `CASA 5.1.1: ${query}`).not.toContain('evil.example');
      expect(location.startsWith('/app/login')).toBe(true);
    }
  });
});

describe('CASA 5.1.2 open redirects', () => {
  test('return_to is followed only to a path in the app', async () => {
    expect(await loginRedirect('return_to=/app/home')).toBe('/app/login?next=%2Fapp%2Fhome');
    for (const target of [
      'https://evil.example/',
      '//evil.example/app',
      '/app//evil.example',
      '/elsewhere',
      'javascript:alert(1)',
    ])
      expect(
        await loginRedirect(`return_to=${encodeURIComponent(target)}`),
        `CASA 5.1.2: ${target}`,
      ).toBe('/app/login');
  });

  test('connecting takes only the server’s own callback as redirect_uri', async () => {
    const response = await startConnect({ redirect_uri: 'https://evil.example/callback' });
    expect(response.status, 'CASA 5.1.2: foreign redirect_uri refused').toBe(422);
    expect(await response.json()).toMatchObject({ reason: 'redirect_uri_not_allowed' });
    expect((await startConnect({})).status).toBe(200);
  });

  test('a phone or web app sign-in returns only to a registered scheme or origin', async () => {
    const start = (body: Record<string, unknown>) =>
      app.request(`${BASE}/auth/mobile/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challenge: 'c'.repeat(43),
          state: randomToken(),
          ...body,
        }),
      });
    const web = await start({ platform: 'web', web_app: 'https://evil.example' });
    expect(web.status, 'CASA 5.1.2: unregistered web app origin').toBe(422);
    expect(await web.json()).toMatchObject({ reason: 'unsupported_platform' });
    expect(
      () =>
        resolveClients({
          mobileApps: [{ platform: 'ios', bundleId: 'x', callbackScheme: 'javascript' }],
        }),
      'CASA 5.1.2: a deployment cannot name a script scheme',
    ).toThrow(/not an app's URL scheme/);

    // The phone's own sign-in comes back to its registered scheme.
    const verifier = randomToken(48);
    const started = (await (
      await start({ challenge: await codeChallenge(verifier), platform: 'ios' })
    ).json()) as { authorization_url: string };
    const browser = new Browser(() => app);
    await browser.request(started.authorization_url);
    expect((await browser.signIn('admin@example.com', 'admin-password-1')).status).toBe(200);
    const back = (await browser.request('/app/mobile/return')).headers.get('location')!;
    expect(back.startsWith('com.embassys.ios://auth?'), `CASA 5.1.2: ${back}`).toBe(true);
  });

  test('signing out goes to the provider only at an https:// address from the hook', async () => {
    const me = (await (await owner.request('/v1/me')).json()) as { id: string };
    // The admin signs in with the deployment's provider too, so its hook is asked.
    await harness.db.insert(schema.account).values({
      id: crypto.randomUUID(),
      accountId: 'casa-sub',
      providerId: 'oidc',
      userId: me.id,
      idToken: 'casa-id-token',
      updatedAt: new Date(),
    });
    const out = async (answer: string | null) => {
      signOutAnswer = answer;
      const browser = new Browser(() => app);
      expect((await browser.signIn('admin@example.com', 'admin-password-1')).status).toBe(200);
      return ((await (await browser.json('/auth/logout', {})).json()) as { logout_url: string })
        .logout_url;
    };
    for (const answer of ['javascript:alert(1)', 'http://idp.example/logout', 'data:text/html,x'])
      expect(await out(answer), `CASA 5.1.2: ${answer}`).toBe('/app/login?signed_out=1');
    expect(await out('https://idp.example/logout')).toBe('https://idp.example/logout');
  });
});

describe('CASA 5.1.3 no dynamic code execution', () => {
  test('neither the app’s nor the server pages’ CSP allows unsafe-eval', async () => {
    const appPage = await new Browser(() => app).request('/app/login');
    const page = await serverPage();
    for (const csp of [
      appPage.headers.get('content-security-policy'),
      page.headers.get('content-security-policy'),
    ]) {
      expect(csp, 'CASA 5.1.3: a CSP is sent').toBeTruthy();
      expect(csp, 'CASA 5.1.3: no unsafe-eval').not.toContain('unsafe-eval');
      expect(csp).not.toContain('wasm-unsafe-eval');
    }
  });
});

describe('CASA 5.1.4 server-side template injection', () => {
  test('server pages escape every value they insert', () => {
    serverPagesEscape();
  });
});

describe('CASA 5.1.5 server-side request forgery', () => {
  test('a webhook callback must be https with no credentials, fragment or control characters', () => {
    expect(callbackUrl('https://hooks.example.com/casa')).toBe('https://hooks.example.com/casa');
    for (const url of [
      'http://hooks.example.com/casa',
      'https://user:pass@hooks.example.com/',
      'https://hooks.example.com/#x',
      'https://hooks.example.com/\n',
      'file:///etc/passwd',
      'gopher://hooks.example.com/',
    ])
      expect(() => callbackUrl(url), `CASA 5.1.5: ${url}`).toThrow();
  });

  test('private, loopback, link-local, CGNAT and metadata addresses are refused', () => {
    for (const ip of [
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '127.0.0.1',
      '0.0.0.0',
      '169.254.169.254',
      '100.64.0.1',
      '192.0.2.1',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '2002:7f00:1::',
    ])
      expect(isPublicAddress(ip), `CASA 5.1.5: ${ip} must not be public`).toBe(false);
    for (const ip of ['93.184.216.34', '2606:4700::1111'])
      expect(isPublicAddress(ip), `CASA 5.1.5: ${ip} is public`).toBe(true);
  });

  test('on Node a name is resolved once and refused if any address is not public', async () => {
    const failure = await new Promise<Error | null>((resolve) =>
      publicLookup('localhost', {}, (error: Error | null) => resolve(error)),
    );
    expect(failure?.message, 'CASA 5.1.5: localhost resolves to a refused address').toBe(
      'blocked_address',
    );
  });

  test('a webhook follows no redirect, has a timeout and a size cap', async () => {
    expect(TIMEOUT_MS, 'CASA 5.1.5: webhook timeout').toBe(10_000);
    expect(MAX_RESPONSE_BYTES, 'CASA 5.1.5: webhook answer cap').toBe(32_768);
    const calls: RequestInit[] = [];
    let answer = new Response('', { status: 302, headers: { location: 'http://127.0.0.1/' } });
    const post = fetchWebhook((async (_url: string, init: RequestInit) => {
      calls.push(init);
      return answer;
    }) as unknown as typeof fetch);
    const sent = await post('https://hooks.example.com/casa', '{}', {});
    expect(sent.status, 'CASA 5.1.5: a redirect is answered, not followed').toBe(302);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe('manual');
    expect(calls[0]!.signal, 'CASA 5.1.5: the send has a timeout').toBeInstanceOf(AbortSignal);
    answer = new Response('x'.repeat(MAX_RESPONSE_BYTES + 1));
    await expect(post('https://hooks.example.com/casa', '{}', {})).rejects.toThrow(
      'response_too_large',
    );
    for (const literal of ['https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/'])
      await expect(post(literal, '{}', {}), `CASA 5.1.5: ${literal}`).rejects.toThrow(
        'blocked_address',
      );
    expect(calls).toHaveLength(2);
  });

  test('a client metadata document is fetched only over HTTPS from a host name', async () => {
    const calls: RequestInit[] = [];
    const fetchDocument = platformFetchClientMetadata((async (_url: URL, init: RequestInit) => {
      calls.push(init);
      return Response.json({});
    }) as unknown as typeof fetch);
    for (const url of [
      'http://client.example/meta.json',
      'https://127.0.0.1/meta.json',
      'https://[::1]/meta.json',
      'https://user:pass@client.example/meta.json',
    ])
      await expect(fetchDocument(url), `CASA 5.1.5: ${url}`).rejects.toThrow(/HTTPS/);
    await fetchDocument('https://client.example/meta.json');
    expect(calls).toEqual([expect.objectContaining({ redirect: 'manual' })]);
  });
});

describe('CASA 5.1.6 XML injection', () => {
  test('an XML body is never parsed', async () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x><email>admin@example.com</email><password>admin-password-1</password></x>`;
    const send = (browser: Browser, path: string) =>
      browser.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/xml' },
        body: xml,
      });
    const signIn = await send(new Browser(() => app), '/api/auth/sign-in/email');
    expect(signIn.status, 'CASA 5.1.6: XML sign-in refused').toBeGreaterThanOrEqual(400);
    expect(signIn.status).toBeLessThan(500);
    expect(await signIn.text()).not.toContain('root:');
    const api = await send(owner, '/v1/connections/start');
    expect(api.status, 'CASA 5.1.6: XML API body refused').toBe(422);
  });
});

describe('CASA 5.1.7 cross-site scripting', () => {
  test('app pages carry a strict nonce CSP with no inline scripts and no framing', async () => {
    const browser = new Browser(() => app);
    const csp = (await browser.request('/app/login')).headers.get('content-security-policy')!;
    const next = (await browser.request('/app/login')).headers.get('content-security-policy')!;
    const scripts = csp.match(/script-src ([^;]*)/)![1]!;
    expect(scripts, 'CASA 5.1.7: app script-src').toMatch(/^'self' 'nonce-[^']+'$/);
    expect(csp, 'CASA 5.1.7: no unsafe-inline scripts').not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("default-src 'self'");
    expect(csp, 'CASA 5.1.7: frame-ancestors').toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(next.match(/'nonce-([^']+)'/)![1], 'CASA 5.1.7: a nonce per response').not.toBe(
      csp.match(/'nonce-([^']+)'/)![1],
    );
  });

  test('server pages carry a nonce CSP with default-src none', async () => {
    const response = await serverPage();
    expect(response.headers.get('content-type')).toContain('text/html');
    const csp = response.headers.get('content-security-policy')!;
    expect(csp.match(/script-src ([^;]*)/)![1], 'CASA 5.1.7: server page script-src').toMatch(
      /^'nonce-[^']+'$/,
    );
    expect(csp).toContain("default-src 'none'");
    expect(csp, 'CASA 5.1.7: frame-ancestors').toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('server pages escape every value they insert', () => {
    serverPagesEscape();
  });

  test('a downloaded attachment is sandboxed and never sniffed', async () => {
    const token = await assistantToken(() => app, owner, CLIENT, CALLBACK);
    const me = (await (await owner.request('/v1/me')).json()) as { id: string };
    const { vault } = await Keyring.open({
      secret: SECRET,
      settings: harness.storage.system.settings,
    });
    await harness.storage.system.connections.save({
      ownerId: idOf('user', me.id),
      connector: 'google',
      subject: 'g-casa',
      label: 'casa@example.com',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      accessToken: await vault.seal('ya29.casa', `access:${me.id}:google:g-casa`),
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const read = await toolCall(() => app, token, 'read_email', { query_search: 'invoice' });
    expect(read, JSON.stringify(read)).toMatchObject({ status: 'succeeded' });
    const ready = await toolCall(() => app, token, 'get_attachment_download', {
      execution_id: read.execution_id,
      record_index: 0,
      attachment_index: 0,
    });
    expect(ready, JSON.stringify(ready)).toMatchObject({ status: 'succeeded' });
    const [, fragment] = (ready.download_url as string).split('#');
    const [execution, linkToken] = fragment!.split('/');
    const downloaded = await app.request(`${BASE}/v1/attachment-download/${execution}`, {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: linkToken! }).toString(),
    });
    expect(await downloaded.text()).toBe(INVOICE);
    expect(downloaded.headers.get('content-security-policy'), 'CASA 5.1.7: sandbox').toBe(
      "sandbox; default-src 'none'",
    );
    expect(downloaded.headers.get('x-content-type-options'), 'CASA 5.1.7: nosniff').toBe('nosniff');
    // An HTML attachment is a file to save, never a page.
    expect(downloaded.headers.get('content-type')).toBe('application/octet-stream');
    expect(downloaded.headers.get('content-disposition')).toMatch(/^attachment;/);
  });
});

describe('CASA 5.1.8 SQL injection', () => {
  test('a name written into SQL text must match ^[a-z_]+$; values stay parameters', () => {
    const column = schema.connections.scopes as never;
    expect(() => postgresDialect.jsonDrop(column, 'sealed')).not.toThrow();
    for (const name of ["x' or '1", 'a;drop table x', 'A', 'a1', 'a-b', ''])
      expect(() => postgresDialect.jsonDrop(column, name), `CASA 5.1.8: ${name}`).toThrow(
        'Not a key',
      );
  });

  test('the server’s database role cannot change the schema', async () => {
    const role = await testStorage({ role: 'embassy_app' });
    try {
      for (const statement of [
        'create table casa_extra (id int)',
        'alter table "user" add column casa text',
        'drop table connections',
        'create schema casa',
      ])
        await expect(role.db.execute(statement), `CASA 5.1.8: ${statement}`).rejects.toThrow();
    } finally {
      await role.close();
    }
  });
});

describe('CASA 5.1.10 file inclusion', () => {
  test('/assets serves only the build’s named files; a path out of it finds nothing', async () => {
    expect((await app.request(`${BASE}${STYLESHEET}`)).status).toBe(200);
    for (const path of [
      '/assets/nothing.js',
      '/assets/%2e%2e/package.json',
      '/assets/..%2f..%2fpackage.json',
      '/assets/app/%2e%2e/%2e%2e/%2e%2e/package.json',
      '/assets/....//package.json',
    ]) {
      const response = await app.request(`${BASE}${path}`);
      expect(response.status, `CASA 5.1.10: ${path}`).toBe(404);
      expect(await response.text()).not.toContain('"dependencies"');
    }
  });
});

describe('CASA 5.2.1 malicious file uploads', () => {
  test('request bodies are capped at 64 KiB, and 2 MiB on the APIs', async () => {
    expect(MAX_BODY, 'CASA 5.2.1: body cap').toBe(64 * 1024);
    expect(MAX_API_BODY, 'CASA 5.2.1: API body cap').toBe(2 * 1024 * 1024);
    const post = (path: string, size: number) =>
      embassy.fetch(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: new Uint8Array(size).fill(0x20),
        }),
      );
    expect((await post('/api/auth/sign-in/email', MAX_BODY)).status).not.toBe(413);
    expect((await post('/api/auth/sign-in/email', MAX_BODY + 1)).status).toBe(413);
    expect((await post('/v1/me', MAX_API_BODY)).status).not.toBe(413);
    expect((await post('/v1/me', MAX_API_BODY + 1)).status).toBe(413);
  });

  test('no endpoint takes a multipart upload', async () => {
    const form = () => {
      const data = new FormData();
      data.set('connector_slug', 'google_gmail');
      data.set('redirect_uri', `${BASE}/app/connections/callback`);
      data.set('file', new Blob([XSS], { type: 'text/html' }), 'casa.html');
      return data;
    };
    const api = await owner.request('/v1/connections/start', { method: 'POST', body: form() });
    expect(api.status, 'CASA 5.2.1: multipart API body refused').toBe(422);
    const data = new FormData();
    data.set('email', 'admin@example.com');
    data.set('password', 'admin-password-1');
    data.set('file', new Blob([XSS], { type: 'text/html' }), 'casa.html');
    const signIn = await new Browser(() => app).request('/api/auth/sign-in/email', {
      method: 'POST',
      body: data,
    });
    expect(signIn.status, 'CASA 5.2.1: multipart sign-in refused').toBeGreaterThanOrEqual(400);
  });
});
