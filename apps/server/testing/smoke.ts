/**
 * Connects to a running server the way Claude and ChatGPT do and calls
 * read_calendar: discovery, dynamic client registration, sign-in, consent,
 * PKCE token exchange, then MCP over HTTP. `scripts/smoke.ts` runs it against
 * a live server; the Cloudflare adapter's tests run it against the Worker.
 *
 * It signs the owner in with email and password. Given `setup`, it first sets
 * up a new server the way its admin would, which makes that owner the admin,
 * and can save the Google OAuth client through the admin API. Registration is
 * off on a new server (D132); with `setup` the admin turns it on first.
 */
export interface SmokeSignIn {
  email: string;
  password: string;
}

export interface SmokeSetup {
  /** The server's deploy secret (`EMBASSY_SECRET`). */
  secret: string;
  /** Saved through the admin API after setup. */
  google?: { clientId: string; clientSecret: string } | undefined;
}

export interface SmokeOptions {
  /** The server's origin, for example `http://localhost:5173`. */
  base: string;
  signIn: SmokeSignIn;
  /** Sets up a new server first; a server already set up is left as it is. */
  setup?: SmokeSetup | undefined;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Called after each step that passed. */
  log?: (step: string, detail: string) => void;
}

export interface SmokeResult {
  owner: { id: string; email: string };
  /** The MCP endpoint and an access token for it, as an assistant would hold them. */
  mcpUrl: string;
  accessToken: string;
  tools: string[];
  readCalendar: { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  /** A request in the signed-in person's browser session, for the app's `/v1` calls. */
  request(path: string, body?: unknown, method?: string): Promise<Response>;
}

// Never visited: the flow reads the code from the consent answer.
const REDIRECT = 'https://smoke.invalid/callback';

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function json<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

export async function isTransientWorkerNotFound(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.headers.has('cf-ray') && !contentType.includes('text/html')) return false;
  const body = await response.clone().text();
  return (
    body.includes('Error 1042') ||
    body.includes('No Workers script was found') ||
    body.includes('There is nothing here yet') ||
    body.includes('cf-error-details') ||
    body.includes('class="no-js ie6 oldie"')
  );
}

/**
 * Wraps `fetch` to retry transient Cloudflare Workers edge-propagation `404` HTML
 * responses and brief edge connection resets (`TypeError: fetch failed`) on freshly
 * deployed origins without retrying real application `404` responses.
 */
export async function fetchWithEdgeRetry(
  input: string | URL,
  init?: RequestInit,
  options: {
    fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
    retries?: number;
    delayMs?: number;
  } = {},
): Promise<Response> {
  const rawFetch = options.fetch ?? ((url, req) => globalThis.fetch(url, req));
  const retries = options.retries ?? 5;
  const delayMs = options.delayMs ?? 1_500;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await rawFetch(input, init);
      if (attempt >= retries || !(await isTransientWorkerNotFound(response))) return response;
    } catch (error) {
      if (attempt >= retries || !(error instanceof TypeError)) throw error;
    }
    await new Promise((done) => setTimeout(done, delayMs));
  }
}

export async function smoke(options: SmokeOptions): Promise<SmokeResult> {
  const { base, signIn } = options;
  const rawFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const fetch = (input: string, init?: RequestInit): Promise<Response> =>
    fetchWithEdgeRetry(input, init, {
      fetch: (url, req) => rawFetch(String(url), req),
    });
  const step = (name: string, detail = '') => options.log?.(name, detail);
  const cookies = new Map<string, string>();

  async function call(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (cookies.size) headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method && init.method !== 'GET') headers.set('origin', base);
    const response = await fetch(url.startsWith('http') ? url : `${base}${url}`, {
      ...init,
      headers,
      redirect: 'manual',
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const index = pair.indexOf('=');
      cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1));
    }
    return response;
  }

  const { email, password } = signIn;
  if (options.setup) {
    const response = await call('/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        secret: options.setup.secret,
        publicUrl: base,
        name: email.split('@')[0],
        email,
        password,
      }),
    });
    if (response.status === 409) step('the server was set up already');
    else {
      await json(response, 'setup');
      step('set up the server', `${email} is the admin`);
    }
  }
  await json(
    await call('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    }),
    'sign-in',
  );
  if (options.setup?.google) {
    const saved = await call('/v1/admin/connectors/google', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options.setup.google),
    });
    if (saved.status !== 200)
      throw new Error(
        `saving the Google client: ${saved.status} ${(await saved.text()).slice(0, 300)}`,
      );
    step('saved the Google OAuth client');
  }
  if (options.setup) {
    const opened = await call('/v1/admin/assistants/registration/on', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (opened.status !== 200)
      throw new Error(
        `turning registration on: ${opened.status} ${(await opened.text()).slice(0, 300)}`,
      );
    step('turned client registration on');
  }

  // Fresh edge deployments (e.g. a new Cloudflare Worker) can briefly answer 404 right after setup.
  let unauthorized = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  for (let attempt = 0; attempt < 5 && unauthorized.status === 404; attempt++) {
    await new Promise((done) => setTimeout(done, 1_000));
    unauthorized = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  }
  const challenge = unauthorized.headers.get('www-authenticate') ?? '';
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  if (unauthorized.status !== 401 || !metadataUrl)
    throw new Error(`/mcp did not challenge: ${unauthorized.status} ${challenge}`);
  step('/mcp asks for a token', metadataUrl);

  const resource = await json<{ resource: string; authorization_servers: string[] }>(
    await fetch(metadataUrl),
    'resource metadata',
  );
  const issuer = new URL(resource.authorization_servers[0]!);
  const server = await json<Record<string, string>>(
    await fetch(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`),
    'authorization server metadata',
  );
  step('discovered the authorization server', server.issuer);
  if (!server.registration_endpoint)
    throw new Error('the server takes no client registration: an admin turns it on (D132)');

  const client = await json<{ client_id: string }>(
    await fetch(server.registration_endpoint!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Embassy smoke test',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    }),
    'client registration',
  );
  step('registered a client', client.client_id);

  const session = await json<{ user: { id: string; email: string } } | null>(
    await call('/api/auth/get-session'),
    'session',
  );
  if (!session) throw new Error('sign-in did not create a session');
  const owner = { id: session.user.id, email: session.user.email };
  step('signed in', owner.email);

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challengeHash = b64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  );
  const authorize = new URL(server.authorization_endpoint!);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope: 'openid profile email offline_access',
    state: 'smoke',
    code_challenge: challengeHash,
    code_challenge_method: 'S256',
    resource: resource.resource,
  }).toString();
  // Browsers get a redirect; fetch clients (like this one) get `{ redirect, url }`.
  const toConsent = await call(authorize.href);
  const next =
    toConsent.headers.get('location') ?? ((await toConsent.json()) as { url?: string }).url ?? '';
  const consentUrl = new URL(next, base);
  if (consentUrl.pathname !== '/app/consent')
    throw new Error(`authorize went to ${consentUrl.href}`);
  const decided = await json<{ url: string }>(
    await call('/api/auth/oauth2/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    }),
    'consent',
  );
  const code = new URL(decided.url).searchParams.get('code');
  step('consented');

  const tokens = await json<{ access_token: string; refresh_token?: string }>(
    await fetch(server.token_endpoint!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        redirect_uri: REDIRECT,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: resource.resource,
      }),
    }),
    'token',
  );
  step(
    'got an access token',
    tokens.refresh_token ? 'with a refresh token' : 'without a refresh token',
  );

  let id = 0;
  async function rpc(method: string, params: unknown): Promise<unknown> {
    const response = await fetch(resource.resource, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method}: ${response.status} ${text.slice(0, 300)}`);
    const data = response.headers.get('content-type')?.includes('text/event-stream')
      ? (text
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .at(-1) ?? '')
      : text;
    const body = JSON.parse(data) as { result?: unknown; error?: unknown };
    if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  }

  const init = (await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'embassy-smoke', version: '1' },
  })) as { serverInfo: { name: string; version: string } };
  step('MCP initialized', `${init.serverInfo.name} ${init.serverInfo.version}`);
  const tools = (await rpc('tools/list', {})) as { tools: { name: string }[] };
  step('tools', tools.tools.map((t) => t.name).join(', '));
  const result = (await rpc('tools/call', {
    name: 'read_calendar',
    arguments: { show_titles: true, target: owner.email },
  })) as {
    isError?: boolean;
    structuredContent?: unknown;
    content: { text: string }[];
  };
  const status = (result.structuredContent as { status?: string } | undefined)?.status;
  step(
    result.isError
      ? 'read_calendar answered with a refusal'
      : status === 'waiting'
        ? 'read_calendar is waiting for the owner'
        : 'read_calendar returned events',
    result.isError
      ? (result.content[0]?.text ?? '')
      : JSON.stringify(result.structuredContent).slice(0, 300),
  );
  return {
    owner,
    mcpUrl: resource.resource,
    accessToken: tokens.access_token,
    tools: tools.tools.map((t) => t.name),
    readCalendar: result,
    request: (path, body, method) =>
      call(
        path,
        body === undefined
          ? method
            ? { method }
            : {}
          : {
              method: method ?? 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            },
      ),
  };
}
