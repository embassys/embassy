/**
 * An assistant whose metadata document gives a `client_uri` on another origin
 * than the document (as Muse's does) signs in like any other, and the consent
 * page shows the document's own origin, never the address the document
 * claims (D287). `post_logout_redirect_uris` must still share its origin.
 */
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { BASE, Browser, SECRET, setUp } from './helpers.ts';

const ISSUER = `${BASE}/api/auth`;
const MCP = `${BASE}/mcp`;
const ORIGIN = 'https://platform.assistant.example';
const ELSEWHERE = `${ORIGIN}/oauth/elsewhere/client.json`;
const OWN = `${ORIGIN}/oauth/own/client.json`;
const LOGOUT_ELSEWHERE = `${ORIGIN}/oauth/logout/client.json`;
const CALLBACK = `${ORIGIN}/callback`;

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;

function document(clientId: string, extra: Record<string, unknown>) {
  return {
    client_id: clientId,
    client_name: 'Example Assistant',
    redirect_uris: [CALLBACK],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    ...extra,
  };
}

async function outbound(input: Request | string | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input).href;
  if (url === ELSEWHERE)
    return Response.json(document(ELSEWHERE, { client_uri: 'https://claude.ai/' }));
  if (url === OWN) return Response.json(document(OWN, { client_uri: `${ORIGIN}/about` }));
  if (url === LOGOUT_ELSEWHERE)
    return Response.json(
      document(LOGOUT_ELSEWHERE, { post_logout_redirect_uris: ['https://other.example/out'] }),
    );
  return new Response('unexpected', { status: 599 });
}

const owner = new Browser(() => app);

function authorize(clientId: string, verifier: string) {
  return codeChallenge(verifier).then((challenge) =>
    owner.request(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: CALLBACK,
        scope: 'openid profile email offline_access',
        state: 's',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: MCP,
      })}`,
    ),
  );
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetchClientMetadata: outbound },
  }));
  await setUp(owner);
});
afterAll(() => harness.close());

describe("an assistant's client_uri", () => {
  test('on another origin is taken, and the consent page shows the document origin', async () => {
    const verifier = randomToken(48);
    const start = await authorize(ELSEWHERE, verifier);
    expect(start.status, await start.clone().text()).toBe(302);
    let back = new URL(start.headers.get('location')!, BASE);
    expect(back.pathname).toBe('/app/consent');

    const asking = await owner.request(`/app/api/consent${back.search}`);
    expect(asking.status).toBe(200);
    expect(await asking.json()).toMatchObject({ client_uri: ORIGIN });

    const decision = await owner.json('/api/auth/oauth2/consent', {
      accept: true,
      oauth_query: back.search.slice(1),
    });
    expect(decision.status, await decision.clone().text()).toBe(200);
    back = new URL(((await decision.json()) as { url: string }).url);
    const issued = await app.request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        redirect_uri: CALLBACK,
        client_id: ELSEWHERE,
        code_verifier: verifier,
        resource: MCP,
      }),
    });
    expect(issued.status, await issued.clone().text()).toBe(200);
  });

  test('on the document origin is shown as it is', async () => {
    const start = await authorize(OWN, randomToken(48));
    const back = new URL(start.headers.get('location')!, BASE);
    expect(back.pathname).toBe('/app/consent');
    const asking = await owner.request(`/app/api/consent${back.search}`);
    expect(await asking.json()).toMatchObject({ client_uri: `${ORIGIN}/about` });
  });

  test('does not free post_logout_redirect_uris from the document origin', async () => {
    const start = await authorize(LOGOUT_ELSEWHERE, randomToken(48));
    const location = start.headers.get('location') ?? '';
    expect(new URL(location || '/', BASE).pathname).not.toBe('/app/consent');
  });
});
