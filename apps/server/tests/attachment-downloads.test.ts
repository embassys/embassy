/**
 * End-to-end attachment download flows (D38, D282):
 * 1. Browser / MCP App card: `download_url` (`#fragment`) -> HTML trampoline -> `POST /v1/attachment-download/:id`
 * 2. `io.modelcontextprotocol/files` host: `_meta` path + `GET /v1/attachment-download/:id` with `Authorization: Bearer` + `X-Download-Token`
 * 3. Autonomous HTTP agent: `GET /v1/attachment-download/:id` with `X-Download-Token` alone (up to 10 MiB, never query strings)
 * 4. Sandboxed / MCP-only host: `download_attachment` MCP tool (UTF-8 text, PNG image, PDF blob, 2 MiB inline cap, caller checks)
 */
import { people } from '@embassys/people';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createEmbassy, type Embassy } from '../src/index.ts';
import {
  ADMIN,
  allowReads,
  assistantToken,
  BASE,
  Browser,
  linkOf,
  SECRET,
  setUp,
} from './helpers.ts';

const CIMD_CLIENT = 'https://client.example/oauth/metadata.json';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function mcpRpc(
  app: () => Hono,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const response = await app().request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(response.status, `${method} status`).toBe(200);
  const text = await response.text();
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6))
    .at(-1);
  return (JSON.parse(data ?? text) as { result: Record<string, unknown> }).result;
}

const TEXT_BYTES = new Uint8Array(new TextEncoder().encode('Invoice #42: total $100\n'));
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const PDF_BYTES = new Uint8Array(new TextEncoder().encode('%PDF-1.7\n%binary-attachment\n'));
const LARGE_BYTES = (() => {
  const buf = new Uint8Array(new ArrayBuffer(2 * 1024 * 1024 + 512));
  buf.fill(0x5a);
  return buf;
})();

const ATTACHMENTS = [
  { id: 'att-txt', filename: 'notes.txt', mimeType: 'text/plain', bytes: TEXT_BYTES },
  { id: 'att-png', filename: 'receipt.png', mimeType: 'image/png', bytes: PNG_BYTES },
  { id: 'att-pdf', filename: 'invoice.pdf', mimeType: 'application/pdf', bytes: PDF_BYTES },
  {
    id: 'att-big',
    filename: 'archive.bin',
    mimeType: 'application/octet-stream',
    bytes: LARGE_BYTES,
  },
] as const;

function makeOutbound(getScopes: () => string) {
  return async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.href === CIMD_CLIENT) {
      return Response.json({
        client_id: CIMD_CLIENT,
        client_name: 'Example Agent',
        client_uri: 'https://client.example',
        redirect_uris: ['https://client.example/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      });
    }
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
      return Response.json({
        access_token: 'g-access',
        refresh_token: 'g-refresh',
        expires_in: 3600,
        scope: getScopes(),
      });
    }
    if (url.hostname === 'openidconnect.googleapis.com' && url.pathname === '/v1/userinfo') {
      return Response.json({ sub: 'google-sub-dl', email: people.ada.email });
    }
    if (url.hostname === 'gmail.googleapis.com' && url.pathname === '/gmail/v1/users/me/messages') {
      return Response.json({ messages: [{ id: 'msg-1', threadId: 't-1' }] });
    }
    if (
      url.hostname === 'gmail.googleapis.com' &&
      url.pathname === '/gmail/v1/users/me/messages/msg-1'
    ) {
      return Response.json({
        id: 'msg-1',
        threadId: 't-1',
        internalDate: String(Date.parse('2026-12-08T10:00:00Z')),
        snippet: 'See attached files.',
        labelIds: ['INBOX'],
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: `${people.noor.name} <${people.noor.email}>` },
            { name: 'To', value: people.ada.email },
            { name: 'Subject', value: 'Quarterly invoices' },
            { name: 'Date', value: 'Tue, 08 Dec 2026 10:00:00 +0000' },
          ],
          parts: [
            {
              mimeType: 'text/plain',
              body: { data: toBase64Url(new TextEncoder().encode('See attached files.')) },
            },
            ...ATTACHMENTS.map((a) => ({
              filename: a.filename,
              mimeType: a.mimeType,
              body: { attachmentId: a.id, size: a.bytes.byteLength },
            })),
          ],
        },
      });
    }
    const attMatch = /^\/gmail\/v1\/users\/me\/messages\/msg-1\/attachments\/([^/]+)$/.exec(
      url.pathname,
    );
    if (url.hostname === 'gmail.googleapis.com' && attMatch) {
      const found = ATTACHMENTS.find((a) => a.id === attMatch[1]);
      if (!found) return new Response('not found', { status: 404 });
      return Response.json({
        size: found.bytes.byteLength,
        data: toBase64Url(found.bytes),
      });
    }
    return new Response(`unexpected ${url.href}`, { status: 599 });
  };
}

async function connectGoogle(
  browser: Browser,
  setScopes: (scopes: string) => void,
): Promise<string> {
  const start = await browser.form('/v1/connections/google/start', {});
  expect(start.status).toBe(303);
  const authUrl = new URL(start.headers.get('location')!);
  setScopes(authUrl.searchParams.get('scope') ?? '');
  const state = authUrl.searchParams.get('state')!;
  const cb = await browser.request(`/v1/connections/google/callback?code=g-code&state=${state}`);
  expect(cb.status, await cb.clone().text()).toBe(302);
  // Its agents read it at once (every tool asks by default, D289).
  await allowReads(browser);
  const list = (await (await browser.request('/v1/connections')).json()) as {
    id: string;
    connector_slug?: string;
  }[];
  return list.find((c) => c.connector_slug === 'google_gmail')!.id;
}

describe('attachment downloads across browser, HTTP, /files, and MCP tool flows (D282)', () => {
  let harness: Awaited<ReturnType<typeof testStorage>>;
  let embassy: Embassy;
  let app: Hono;
  let owner: Browser;
  let asker: Browser;
  let ownerToken: string;
  let askerToken: string;
  let emailConnectionId: string;
  let executionId: string;

  beforeAll(async () => {
    harness = await testStorage();
    let grantedScopes = '';
    const outbound = makeOutbound(() => grantedScopes);
    embassy = await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: { fetch: outbound, fetchClientMetadata: outbound },
      timing: { requestWaitMs: 0 },
    });
    app = embassy.app;
    owner = new Browser(() => app);
    await setUp(owner);
    expect((await owner.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
    expect(
      (
        await owner.json('/v1/admin/connectors/google', {
          clientId: 'test.apps.googleusercontent.com',
          clientSecret: 'google-secret',
        })
      ).status,
    ).toBe(200);
    emailConnectionId = await connectGoogle(owner, (s) => {
      grantedScopes = s;
    });
    ownerToken = await assistantToken(
      () => app,
      owner,
      CIMD_CLIENT,
      'https://client.example/callback',
    );

    // Invite a second user (Kai) to test caller isolation and delegated attachment downloads.
    const inviteRes = await owner.json('/v1/admin/invites', {
      email: people.kai.email,
      name: people.kai.name,
    });
    expect(inviteRes.status).toBe(200);
    const inviteToken = new URL(await linkOf(inviteRes)).pathname.split('/').pop()!;
    asker = new Browser(() => app);
    expect(
      (
        await asker.json('/v1/invites/accept', {
          token: inviteToken,
          name: people.kai.name,
          username: people.kai.handle,
          password: 'kai-password-1',
        })
      ).status,
    ).toBe(200);
    expect((await asker.signIn(people.kai.email, 'kai-password-1')).status).toBe(200);
    askerToken = await assistantToken(
      () => app,
      asker,
      CIMD_CLIENT,
      'https://client.example/callback',
    );

    // Owner's own assistant reads the email once to establish a kept execution.
    const readRes = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'read_email',
      arguments: { query_search: 'invoices' },
    });
    const structured = readRes.structuredContent as { status: string; execution_id: string };
    expect(structured.status).toBe('succeeded');
    executionId = structured.execution_id;
  });

  afterAll(async () => {
    await harness.close();
  });

  test('initialize advertises io.modelcontextprotocol/files capability', async () => {
    const init = await mcpRpc(() => app, ownerToken, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    const caps = init.capabilities as { extensions?: Record<string, unknown> };
    expect(caps.extensions?.['io.modelcontextprotocol/files']).toEqual({ downloads: true });
    expect(caps.extensions?.['io.modelcontextprotocol/skills']).toEqual({});
  });

  test('Flow 1 (browser / card): fragment link trampoline posts token to POST /v1/attachment-download/:id', async () => {
    const prepared = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'get_attachment_download',
      arguments: { execution_id: executionId, record_index: 0, attachment_index: 0 },
    });
    const out = prepared.structuredContent as { download_url: string; download_token: string };
    const [pageUrl, fragment] = out.download_url.split('#');
    expect(pageUrl).toBe(`${BASE}/v1/attachment-download`);
    const [execFromUrl, tokenFromUrl] = fragment!.split('/');
    expect(execFromUrl).toBe(executionId);
    expect(tokenFromUrl).toBe(out.download_token);

    // The trampoline page never receives the token and returns strict CSP + no-store headers.
    const page = await app.request(pageUrl!);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await page.text()).toContain('/v1/attachment-download/');

    // Same-origin POST returns exact bytes with hardened attachment headers.
    const res = await app.request(`${BASE}/v1/attachment-download/${execFromUrl}`, {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokenFromUrl! }).toString(),
    });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TEXT_BYTES);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");

    // Cross-site POST is refused by CSRF.
    const crossSite = await app.request(`${BASE}/v1/attachment-download/${execFromUrl}`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: tokenFromUrl! }).toString(),
    });
    expect(crossSite.status).toBe(403);
  });

  test('Flow 2 (io.modelcontextprotocol/files): _meta target downloads via GET with Authorization Bearer + X-Download-Token and enforces caller binding', async () => {
    const prepared = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'get_attachment_download',
      arguments: { execution_id: executionId, record_index: 0, attachment_index: 2 },
    });
    const meta = prepared._meta as {
      'io.modelcontextprotocol/files': {
        downloads: Array<{
          path: string;
          credentials: string;
          headers: Record<string, string>;
          filename: string;
          mimeType: string;
          sizeBytes: number;
          sha256: string;
          expiresAt: string;
        }>;
      };
    };
    const target = meta['io.modelcontextprotocol/files'].downloads[0]!;
    expect(target.path).toBe(`/v1/attachment-download/${executionId}`);
    expect(target.credentials).toBe('include');
    expect(target.filename).toBe('invoice.pdf');
    expect(target.mimeType).toBe('application/pdf');
    expect(target.sizeBytes).toBe(PDF_BYTES.byteLength);
    expect(target.sha256).toBe(await sha256Hex(PDF_BYTES));

    // Host attaches both the MCP OAuth Bearer token (`credentials: "include"`) and `X-Download-Token`.
    const ok = await app.request(`${BASE}${target.path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        ...target.headers,
      },
    });
    expect(ok.status).toBe(200);
    const bytes = new Uint8Array(await ok.arrayBuffer());
    expect(bytes).toEqual(PDF_BYTES);
    expect(await sha256Hex(bytes)).toBe(target.sha256);
    expect(ok.headers.get('content-disposition')).toContain('invoice.pdf');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");

    // Another user's valid MCP OAuth token cannot redeem this download token.
    const wrongUser = await app.request(`${BASE}${target.path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${askerToken}`,
        ...target.headers,
      },
    });
    expect(wrongUser.status).toBe(403);
    expect(await wrongUser.json()).toMatchObject({
      error: 'forbidden',
      reason: 'download_invalid',
    });

    // An invalid Authorization Bearer token is rejected with 401.
    const badAuth = await app.request(`${BASE}${target.path}`, {
      method: 'GET',
      headers: {
        authorization: 'Bearer not-a-real-jwt',
        ...target.headers,
      },
    });
    expect(badAuth.status).toBe(401);

    // Bearer token without X-Download-Token is rejected with 403.
    const noHeader = await app.request(`${BASE}${target.path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(noHeader.status).toBe(403);
  });

  test('Flow 3 (autonomous HTTP agent): GET with X-Download-Token streams >2 MiB files directly and rejects query-string tokens', async () => {
    const prepared = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'get_attachment_download',
      arguments: { execution_id: executionId, record_index: 0, attachment_index: 3 },
    });
    const out = prepared.structuredContent as {
      download_endpoint: string;
      download_token: string;
      sha256: string;
    };
    expect(out.download_endpoint).toBe(`${BASE}/v1/attachment-download/${executionId}`);

    // Query-string token with no X-Download-Token header is refused (tokens never accepted in URLs).
    const queryAttempt = await app.request(
      `${out.download_endpoint}?token=${encodeURIComponent(out.download_token)}`,
      { method: 'GET' },
    );
    expect(queryAttempt.status).toBe(403);
    expect(await queryAttempt.json()).toMatchObject({
      error: 'forbidden',
      reason: 'download_invalid',
    });

    // Missing header or forged token is refused.
    expect((await app.request(out.download_endpoint, { method: 'GET' })).status).toBe(403);
    expect(
      (
        await app.request(out.download_endpoint, {
          method: 'GET',
          headers: { 'x-download-token': 'v1.forged.token' },
        })
      ).status,
    ).toBe(403);

    // Direct GET with X-Download-Token (no cookies, no Origin, no Authorization) downloads the 2 MiB+ file.
    const ok = await app.request(out.download_endpoint, {
      method: 'GET',
      headers: { 'x-download-token': out.download_token },
    });
    expect(ok.status).toBe(200);
    const bytes = new Uint8Array(await ok.arrayBuffer());
    expect(bytes.byteLength).toBe(LARGE_BYTES.byteLength);
    expect(await sha256Hex(bytes)).toBe(out.sha256);
    expect(ok.headers.get('content-disposition')).toContain('archive.bin');
  });

  test('Flow 4 (sandboxed MCP host): download_attachment returns text, image, and blob content, refuses >2 MiB and wrong callers', async () => {
    const prepare = async (attachment_index: number) => {
      const res = await mcpRpc(() => app, ownerToken, 'tools/call', {
        name: 'get_attachment_download',
        arguments: { execution_id: executionId, record_index: 0, attachment_index },
      });
      return res.structuredContent as { download_token: string; sha256: string };
    };

    // 0: UTF-8 text -> resource with text
    const txtPrep = await prepare(0);
    const txtRes = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: executionId, download_token: txtPrep.download_token },
    });
    expect(txtRes.isError).toBeFalsy();
    expect(txtRes.structuredContent).toMatchObject({
      status: 'succeeded',
      execution_id: executionId,
      filename: 'notes.txt',
      media_type: 'text/plain',
      size_bytes: TEXT_BYTES.byteLength,
      sha256: txtPrep.sha256,
      encoding: 'text',
      untrusted_content: true,
    });
    expect(txtRes.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'resource',
        resource: {
          uri: `embassy://attachments/${executionId}/notes.txt`,
          mimeType: 'text/plain',
          text: 'Invoice #42: total $100\n',
        },
      },
    ]);

    // 1: PNG -> MCP image block
    const pngPrep = await prepare(1);
    const pngRes = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: executionId, download_token: pngPrep.download_token },
    });
    expect(pngRes.structuredContent).toMatchObject({
      encoding: 'image',
      media_type: 'image/png',
      size_bytes: PNG_BYTES.byteLength,
    });
    expect(pngRes.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'image',
        mimeType: 'image/png',
        data: toBase64(PNG_BYTES),
      },
    ]);

    // 2: PDF -> MCP EmbeddedResource blob
    const pdfPrep = await prepare(2);
    const pdfRes = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: executionId, download_token: pdfPrep.download_token },
    });
    expect(pdfRes.structuredContent).toMatchObject({
      encoding: 'blob',
      media_type: 'application/pdf',
    });
    expect(pdfRes.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      {
        type: 'resource',
        resource: {
          uri: `embassy://attachments/${executionId}/invoice.pdf`,
          mimeType: 'application/pdf',
          blob: toBase64(PDF_BYTES),
        },
      },
    ]);

    // 3: >2 MiB -> refused inline over MCP with download_too_large
    const bigPrep = await prepare(3);
    const bigRes = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: executionId, download_token: bigPrep.download_token },
    });
    expect(bigRes).toMatchObject({
      isError: true,
      structuredContent: { error: 'download_too_large' },
    });

    // Cross-user caller cannot redeem owner's download_token over MCP.
    const stolen = await mcpRpc(() => app, askerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: executionId, download_token: txtPrep.download_token },
    });
    expect(stolen).toMatchObject({
      isError: true,
      structuredContent: { error: 'download_invalid' },
    });
  });

  test('delegated cross-user permission supports HTTP and MCP downloads and stops immediately when revoked', async () => {
    // Kai asks Ada for her email with invoices.
    const ask = await mcpRpc(() => app, askerToken, 'tools/call', {
      name: 'read_email',
      arguments: { target: ADMIN.email, query_search: 'invoices' },
    });
    const waiting = ask.structuredContent as { status: string; request_id: string };
    expect(waiting.status).toBe('waiting');

    // Ada approves with attachment_downloads enabled.
    const approve = await owner.json(`/v1/requests/${waiting.request_id}/approve`, {
      connection_ids: [emailConnectionId],
      guardrails: { before_release: false },
      attachment_downloads: true,
    });
    expect(approve.status).toBe(201);

    // Kai reads and prepares the attachment download.
    const read = await mcpRpc(() => app, askerToken, 'tools/call', {
      name: 'read_email',
      arguments: {
        target: ADMIN.email,
        query_search: 'invoices',
        request_id: waiting.request_id,
      },
    });
    const readExec = (read.structuredContent as { execution_id: string }).execution_id;
    const prep = await mcpRpc(() => app, askerToken, 'tools/call', {
      name: 'get_attachment_download',
      arguments: { execution_id: readExec, record_index: 0, attachment_index: 0 },
    });
    const { download_endpoint, download_token } = prep.structuredContent as {
      download_endpoint: string;
      download_token: string;
    };

    // Works via GET + X-Download-Token + Bearer token AND via download_attachment MCP tool.
    const viaHttp = await app.request(download_endpoint, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${askerToken}`,
        'x-download-token': download_token,
      },
    });
    expect(viaHttp.status).toBe(200);
    expect(new Uint8Array(await viaHttp.arrayBuffer())).toEqual(TEXT_BYTES);

    const viaMcp = await mcpRpc(() => app, askerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: readExec, download_token },
    });
    expect(viaMcp.isError).toBeFalsy();
    expect(viaMcp.structuredContent).toMatchObject({ filename: 'notes.txt', encoding: 'text' });

    // Once Ada revokes the grant, both HTTP and MCP downloads fail immediately even within 60s.
    const revoke = await owner.json(`/v1/grants/${waiting.request_id}/revoke`, {});
    expect(revoke.status).toBe(200);

    const afterRevokeHttp = await app.request(download_endpoint, {
      method: 'GET',
      headers: { 'x-download-token': download_token },
    });
    expect(afterRevokeHttp.status).toBe(403);
    expect(await afterRevokeHttp.json()).toMatchObject({
      error: 'forbidden',
      reason: 'download_expired',
    });

    const afterRevokeMcp = await mcpRpc(() => app, askerToken, 'tools/call', {
      name: 'download_attachment',
      arguments: { execution_id: readExec, download_token },
    });
    expect(afterRevokeMcp).toMatchObject({
      isError: true,
      structuredContent: { error: 'download_expired' },
    });
  });

  test('disconnecting an assistant blocks both Bearer-authenticated GET and download_attachment', async () => {
    const prep = await mcpRpc(() => app, ownerToken, 'tools/call', {
      name: 'get_attachment_download',
      arguments: { execution_id: executionId, record_index: 0, attachment_index: 0 },
    });
    const { download_endpoint, download_token } = prep.structuredContent as {
      download_endpoint: string;
      download_token: string;
    };

    // Disconnect the assistant on owner's account.
    const creds = (await (await owner.request('/v1/credentials')).json()) as { id: string }[];
    const credId = creds[0]!.id;
    expect((await owner.request(`/v1/credentials/${credId}`, { method: 'DELETE' })).status).toBe(
      204,
    );

    // Bearer-authenticated GET is rejected (401 stale token before reconnect).
    const viaBearer = await app.request(download_endpoint, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'x-download-token': download_token,
      },
    });
    expect(viaBearer.status).toBe(401);

    // Unauthenticated GET with X-Download-Token alone also checks assistant active state -> 403.
    const viaHeader = await app.request(download_endpoint, {
      method: 'GET',
      headers: { 'x-download-token': download_token },
    });
    expect(viaHeader.status).toBe(403);
    expect(await viaHeader.json()).toMatchObject({
      error: 'forbidden',
      reason: 'credential_inactive',
    });

    // Re-allow the assistant so the shared harness stays clean.
    expect((await owner.json(`/v1/credentials/${credId}/allow`, {})).status).toBe(200);
  });
});
