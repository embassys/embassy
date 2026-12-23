/**
 * A browser for tests, and a server set up the way its first admin would
 * (`@embassys/server/testing`): the server's own tests use them, and so can a
 * deployment's tests of its own server. They throw naming what differs, so
 * they need no test framework.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import type { Hono } from 'hono';

export const BASE = 'http://localhost:8787';
export const SECRET = 'test-deploy-secret-0123456789-abcdefghijklmnop';

/** A browser: keeps cookies and sends the Origin header the server expects. */
export class Browser {
  private cookies = new Map<string, string>();
  private readonly app: () => Hono;
  private readonly base: string;

  constructor(app: () => Hono, base = BASE) {
    this.app = app;
    this.base = base;
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size)
      headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method && init.method !== 'GET' && !headers.has('origin'))
      headers.set('origin', this.base);
    const response = await this.app().request(
      path.startsWith('http') ? path : `${this.base}${path}`,
      {
        ...init,
        headers,
        redirect: 'manual',
      },
    );
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, ...rest] = pair!.split('=');
      const value = rest.join('=');
      if (value) this.cookies.set(name!.trim(), value);
      else this.cookies.delete(name!.trim());
    }
    return response;
  }

  json(path: string, body: unknown): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  form(path: string, fields: Record<string, string>): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    });
  }

  /** The cookies it holds, to hand to a real browser. */
  cookieList(): [string, string][] {
    return [...this.cookies];
  }

  async signIn(email: string, password: string): Promise<Response> {
    return this.json('/api/auth/sign-in/email', { email, password });
  }
}

export const ADMIN = { name: 'Ada', email: 'admin@example.com', password: 'admin-password-1' };

/** Runs the setup page as the first admin and signs them in. */
export async function setUp(browser: Browser): Promise<void> {
  const setup = await browser.json('/setup', { secret: SECRET, publicUrl: BASE, ...ADMIN });
  await expectStatus(setup, 200, 'the setup page');
  await expectStatus(await browser.signIn(ADMIN.email, ADMIN.password), 200, "the admin's sign-in");
}

/**
 * Allows the reads on every account the signed-in person has connected, for
 * all their agents, as they would in their settings: every tool asks by
 * default (D289), and a test that is not about asking reads at once.
 */
export async function allowReads(browser: Browser): Promise<void> {
  const listed = await browser.request('/v1/connections');
  await expectStatus(listed, 200, 'the connections');
  const connections = (await listed.json()) as {
    id: string;
    tools: { id: string; effect: string; default: boolean }[];
  }[];
  for (const connection of connections)
    for (const tool of connection.tools)
      if (tool.effect === 'read' && tool.default)
        await expectStatus(
          await browser.request(
            `/v1/connections/${encodeURIComponent(connection.id)}/tools/${encodeURIComponent(tool.id)}`,
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ state: 'allowed' }),
            },
          ),
          200,
          `allowing ${tool.id}`,
        );
}

/** Throws, with the answer's body, unless `response` has this status. */
async function expectStatus(response: Response, status: number, what: string): Promise<void> {
  if (response.status !== status)
    throw new Error(
      `${what} answered ${response.status}, not ${status}: ${await response.clone().text()}`,
    );
}

/** The link an admin call hands over: a new invite or a reset link. */
export async function linkOf(response: Response): Promise<string> {
  const body = (await response.json()) as { link?: { url: string } };
  if (!body.link) throw new Error(`no link in ${JSON.stringify(body)}`);
  return body.link.url;
}

/**
 * Signs in on a phone as the Embassys apps do (`/auth/mobile/*`): a browser of its
 * own signs in and hands back a code, which the app trades for its session.
 */
export async function phoneSession(app: () => Hono, email: string, password: string) {
  const verifier = randomToken(48);
  const json = (path: string, body: unknown) =>
    app().request(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const started = (await (
    await json('/auth/mobile/start', {
      challenge: await codeChallenge(verifier),
      state: randomToken(),
    })
  ).json()) as { authorization_url: string };
  const browser = new Browser(app);
  await expectStatus(await browser.request(started.authorization_url), 302, 'the phone sign-in');
  await expectStatus(await browser.signIn(email, password), 200, 'the sign-in');
  const back = (await browser.request('/app/mobile/return')).headers.get('location')!;
  const code = new URLSearchParams(back.split('?')[1]).get('code');
  const exchanged = await json('/auth/mobile/exchange', { code, verifier });
  await expectStatus(exchanged, 200, 'the code exchange');
  return ((await exchanged.json()) as { session_token: string }).session_token;
}

/**
 * Lets an assistant in for the person signed in to `browser`, as an MCP
 * client does (authorization code with PKCE), and returns its access token.
 */
export async function assistantToken(
  app: () => Hono,
  browser: Browser,
  clientId: string,
  redirectUri: string,
): Promise<string> {
  const mcp = `${BASE}/mcp`;
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    state: 's',
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: mcp,
  });
  const consent = new URL(
    (await browser.request(`/api/auth/oauth2/authorize?${params}`)).headers.get('location')!,
    BASE,
  );
  const decided = (await (
    await browser.json('/api/auth/oauth2/consent', {
      accept: true,
      oauth_query: consent.search.slice(1),
    })
  ).json()) as { url: string };
  const issued = await app().request(`${BASE}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: new URL(decided.url).searchParams.get('code')!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: mcp,
    }),
  });
  return ((await issued.json()) as { access_token: string }).access_token;
}

/** An MCP tool call with an assistant's token; its structured result, or its error. */
export async function toolCall(
  app: () => Hono,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await app().request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await response.text();
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6))
    .at(-1);
  const result = (JSON.parse(data ?? text) as { result: Record<string, unknown> }).result;
  return (result.structuredContent ?? result) as Record<string, unknown>;
}
