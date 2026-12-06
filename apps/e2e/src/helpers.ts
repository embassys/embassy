/**
 * Shared Playwright, OAuth, MCP client and Card Host helpers for the hermetic
 * E2E suite (`apps/e2e`).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CardHost } from '@embassys/card-host';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { rewriteRequestToMock } from '@embassys/mock-provider';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { RunningE2eTarget } from './targets/index.ts';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));
export const ARTIFACTS_DIR = join(REPO, 'test-results/e2e');

/** Launches Chromium, using `CHROMIUM_PATH` when set and `E2E_HEADED=1` for visible debugging. */
export async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.CHROMIUM_PATH?.trim() || undefined;
  const headless = process.env.E2E_HEADED !== '1';
  return chromium.launch({
    headless,
    ...(executablePath ? { executablePath } : {}),
  });
}

/** Waits for the server-rendered React / TanStack Start page to finish hydrating. */
export async function waitHydrated(page: Page): Promise<void> {
  await page.locator('html[data-ready]').waitFor({ timeout: 20_000 });
}

/** Navigates to `url` and waits until React hydration finishes. */
export async function gotoHydrated(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await waitHydrated(page);
}

/**
 * An isolated browser session for one person (separate cookies & storage),
 * wired so browser navigations to mock provider OAuth consent URLs hit the
 * local HTTP mock servers directly.
 */
export interface PersonBrowser {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly errors: string[];
  /** Makes a same-origin authenticated API request using this browser context's session cookies. */
  api(path: string, init?: { method?: string; json?: unknown }): Promise<Response>;
  /** Saves a failure screenshot/trace when `E2E_TRACE=1` or on demand. */
  capture(name: string): Promise<void>;
  close(): Promise<void>;
}

export async function openPersonBrowser(
  browser: Browser,
  target: RunningE2eTarget,
): Promise<PersonBrowser> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    timezoneId: 'UTC',
  });
  const traceEnabled = process.env.E2E_TRACE === '1';
  if (traceEnabled) {
    await context.tracing.start({ screenshots: true, snapshots: true });
  }

  // Forward browser navigations to mock provider authorize pages to our local HTTP mocks.
  const hostToMockUrl = new Map<string, string>();
  for (const mockServer of target.mocks.servers) {
    for (const host of mockServer.provider.hosts) {
      hostToMockUrl.set(host.toLowerCase(), mockServer.url);
    }
  }
  await context.route('https://**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const mockBase = hostToMockUrl.get(url.host.toLowerCase());
    if (!mockBase) {
      await route.abort('blockedbyclient');
      return;
    }
    const headers = await req.allHeaders();
    const forwarded = rewriteRequestToMock(
      new Request(req.url(), {
        method: req.method(),
        headers,
        redirect: 'manual',
      }),
      mockBase,
    );
    const response = await fetch(forwarded, { redirect: 'manual' });
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      respHeaders[key] = value;
    });
    const body = Buffer.from(await response.arrayBuffer());
    await route.fulfill({
      status: response.status,
      headers: respHeaders,
      body,
    });
  });

  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  return {
    context,
    page,
    errors,
    async api(path, init = {}) {
      const cookies = await context.cookies(target.baseUrl);
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      const method = init.method ?? (init.json !== undefined ? 'POST' : 'GET');
      const headers: Record<string, string> = {};
      if (cookieHeader) headers.cookie = cookieHeader;
      if (method !== 'GET') headers.origin = target.baseUrl;
      if (init.json !== undefined) headers['content-type'] = 'application/json';
      const url = path.startsWith('http') ? path : `${target.baseUrl}${path}`;
      return fetch(url, {
        method,
        headers,
        ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
        redirect: 'manual',
      });
    },
    async capture(name: string) {
      await mkdir(ARTIFACTS_DIR, { recursive: true });
      await page.screenshot({ path: join(ARTIFACTS_DIR, `${name}.png`), fullPage: true });
    },
    async close() {
      if (traceEnabled) {
        await mkdir(ARTIFACTS_DIR, { recursive: true });
        await context.tracing.stop({
          path: join(ARTIFACTS_DIR, `trace-${Date.now()}.zip`),
        });
      }
      await context.close();
    },
  };
}

/**
 * Registers an OAuth assistant via real OAuth 2.0 discovery + Dynamic Client
 * Registration + consent + PKCE S256 token exchange, then returns an open
 * official `@modelcontextprotocol/client` connected to `/mcp`.
 */
export async function connectAssistant(
  target: RunningE2eTarget,
  person: PersonBrowser,
  clientName = 'E2E Assistant',
): Promise<{
  mcpUrl: string;
  accessToken: string;
  client: Client;
  close(): Promise<void>;
}> {
  const mcpUrl = `${target.baseUrl}/mcp`;
  const prmRes = await fetch(`${target.baseUrl}/.well-known/oauth-protected-resource`);
  if (!prmRes.ok) throw new Error(`PRM discovery failed: ${prmRes.status}`);
  const prm = (await prmRes.json()) as { authorization_servers: string[] };
  const issuer = prm.authorization_servers[0]!;
  const asRes = await fetch(`${issuer}/.well-known/oauth-authorization-server`);
  if (!asRes.ok) throw new Error(`AS discovery failed: ${asRes.status}`);
  const asMeta = (await asRes.json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
  };

  const redirectUri = 'https://e2e-assistant.invalid/callback';
  const regRes = await fetch(asMeta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!regRes.ok) {
    throw new Error(`DCR failed: ${regRes.status} ${await regRes.text()}`);
  }
  const registered = (await regRes.json()) as { client_id: string };

  const verifier = randomToken(32);
  const challenge = await codeChallenge(verifier);
  const state = randomToken(16);
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', registered.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', 'openid profile email offline_access');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('resource', mcpUrl);

  const authRes = await person.api(authUrl.toString());
  let consentLoc: string | null = null;
  if (authRes.status === 302 || authRes.status === 303) {
    consentLoc = authRes.headers.get('location');
  } else if (authRes.status === 200) {
    const body = (await authRes.json()) as { url?: string };
    consentLoc = body.url ?? null;
  }
  if (!consentLoc) {
    throw new Error(
      `authorize expected 302 or 200 {url}, got ${authRes.status}: ${await authRes.text()}`,
    );
  }
  const consentQuery = new URL(consentLoc, target.baseUrl).search.slice(1);
  let code = new URL(consentLoc, target.baseUrl).searchParams.get('code');

  if (!code) {
    const consentRes = await person.api('/api/auth/oauth2/consent', {
      method: 'POST',
      json: { accept: true, oauth_query: consentQuery },
    });
    if (!consentRes.ok) {
      throw new Error(`consent failed: ${consentRes.status} ${await consentRes.text()}`);
    }
    const consentData = (await consentRes.json()) as {
      url?: string;
      uri?: string;
      redirectURI?: string;
    };
    const finalUri = consentData.url ?? consentData.uri ?? consentData.redirectURI;
    if (!finalUri)
      throw new Error(`consent returned no redirect URI: ${JSON.stringify(consentData)}`);
    code = new URL(finalUri).searchParams.get('code');
  }
  if (!code) throw new Error('OAuth consent did not yield an authorization code');

  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: registered.client_id,
      code_verifier: verifier,
      resource: mcpUrl,
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`token exchange failed: ${tokenRes.status} ${await tokenRes.text()}`);
  }
  const tokens = (await tokenRes.json()) as { access_token: string };

  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );

  return {
    mcpUrl,
    accessToken: tokens.access_token,
    client,
    close: () => client.close(),
  };
}

/**
 * Renders an MCP tool's card in Chromium via `@embassys/card-host` in both
 * light and dark themes, asserting zero console errors and content sizing.
 */
export async function renderToolCardBothThemes(options: {
  host: CardHost;
  client: Client;
  toolName: string;
  input: Record<string, unknown>;
  result: Awaited<ReturnType<Client['callTool']>>;
  screenshotPrefix?: string;
}): Promise<{ lightText: string; darkText: string }> {
  const { tools } = await options.client.listTools();
  const tool = tools.find((t) => t.name === options.toolName);
  if (!tool) throw new Error(`MCP tool "${options.toolName}" not listed`);
  const uri = (tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri;
  if (!uri) throw new Error(`MCP tool "${options.toolName}" has no UI card resource`);
  const view = (await options.client.readResource({ uri })).contents[0] as {
    text?: string;
    _meta?: { ui?: { csp?: Record<string, string[]> } };
  };
  if (!view?.text) throw new Error(`Card resource "${uri}" is empty`);

  type RenderResult = Parameters<CardHost['render']>[0]['toolResult'];
  const texts: Record<'light' | 'dark', string> = { light: '', dark: '' };
  for (const theme of ['light', 'dark'] as const) {
    const rendered = await options.host.render({
      html: view.text,
      csp: view._meta?.ui?.csp,
      toolInput: options.input,
      toolResult: options.result as RenderResult,
      theme,
    });
    if (rendered.errors.length > 0) {
      throw new Error(`Card (${theme}) console errors: ${rendered.errors.join('; ')}`);
    }
    if (!rendered.sizedAfterResult) {
      throw new Error(`Card (${theme}) did not report its content height`);
    }
    texts[theme] = rendered.text;
    if (options.screenshotPrefix && process.env.E2E_TRACE === '1') {
      await mkdir(ARTIFACTS_DIR, { recursive: true });
      await writeFile(
        join(ARTIFACTS_DIR, `${options.screenshotPrefix}-${theme}.png`),
        rendered.screenshot,
      );
    }
  }
  return { lightText: texts.light, darkText: texts.dark };
}
