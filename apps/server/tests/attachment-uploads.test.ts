/**
 * End-to-end staged attachment uploads for `send_email` (D271):
 * MCP `send_email` with `attachments` -> `upload_required` -> `PUT /v1/attachment-upload/:id`
 * -> `send_email` with `attachment_ids` -> owner request/review inspection downloads ->
 * Gmail multipart/mixed upload -> byte cleanup, plus external `scale.blobs` sweep.
 */
import { people } from '@embassys/people';
import { memoryBlobStore } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { MAX_API_BODY } from '../src/body-limit.ts';
import { createEmbassy, type Embassy } from '../src/index.ts';
import { assistantToken, BASE, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

interface GmailSendCapture {
  url: string;
  contentType: string | null;
  body: string;
}

const CIMD_CLIENT = 'https://client.example/oauth/metadata.json';

function makeOutbound(sent: GmailSendCapture[], getScopes: () => string) {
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
      return Response.json({ sub: 'google-sub-1', email: people.ada.email });
    }
    if (
      url.hostname === 'www.googleapis.com' &&
      url.pathname === '/upload/gmail/v1/users/me/messages/send'
    ) {
      sent.push({
        url: url.href,
        contentType: req.headers.get('content-type'),
        body: await req.text(),
      });
      return Response.json({ id: `gmail-msg-${sent.length}`, threadId: 't-1' });
    }
    if (
      url.hostname === 'gmail.googleapis.com' &&
      url.pathname === '/gmail/v1/users/me/messages/send'
    ) {
      sent.push({
        url: url.href,
        contentType: req.headers.get('content-type'),
        body: await req.text(),
      });
      return Response.json({ id: `gmail-plain-${sent.length}`, threadId: 't-1' });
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
  const list = (await (await browser.request('/v1/connections')).json()) as {
    id: string;
    connector_slug?: string;
  }[];
  return list.find((c) => c.connector_slug === 'google_gmail')!.id;
}

describe('staged email attachment uploads over HTTP and MCP', () => {
  let harness: Awaited<ReturnType<typeof testStorage>>;
  let embassy: Embassy;
  let app: Hono;
  let sent: GmailSendCapture[];
  let owner: Browser;
  let asker: Browser;
  let ownerToken: string;
  let askerToken: string;
  let emailConnectionId: string;

  beforeAll(async () => {
    harness = await testStorage();
    sent = [];
    let grantedScopes = '';
    const outbound = makeOutbound(sent, () => grantedScopes);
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

    // Invite a second person (Kai) to test cross-user request & review attachment downloads.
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
  });

  afterAll(() => harness.close());

  test('own-account send_email stages upload, accepts raw PUT without Origin, sends multipart MIME via Gmail, and enforces upload security', async () => {
    const fileBytes = new TextEncoder().encode('%PDF-1.4\nhello report\n');
    const staged = await toolCall(() => app, ownerToken, 'send_email', {
      to: people.bob.email,
      subject: 'Q4 Report',
      body: 'Please find the report attached.',
      attachments: [
        { filename: 'report.pdf', media_type: 'application/pdf', size_bytes: fileBytes.byteLength },
      ],
    });
    expect(staged.error).toBeUndefined();
    const sc = staged as unknown as {
      status: string;
      stage: string;
      terminal: boolean;
      uploads: {
        upload_id: string;
        filename: string;
        media_type: string;
        size_bytes: number;
        upload_url: string;
        upload_token: string;
        expires_at: string;
      }[];
    };
    expect(sc.status).toBe('upload_required');
    expect(sc.stage).toBe('upload');
    expect(sc.terminal).toBe(false);
    expect(sc.uploads).toHaveLength(1);
    const offer = sc.uploads[0]!;
    expect(offer.upload_url).toBe(`${BASE}/v1/attachment-upload/${offer.upload_id}`);

    // Missing or wrong token is refused with 403 (even without Origin header).
    const noToken = await app.request(offer.upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf' },
      body: fileBytes,
    });
    expect(noToken.status).toBe(403);

    const badToken = await app.request(offer.upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf', 'x-upload-token': 'forged' },
      body: fileBytes,
    });
    expect(badToken.status).toBe(403);

    // Over 2 MiB body is refused with 413 before the route reads it.
    const tooBig = await app.request(offer.upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf', 'x-upload-token': offer.upload_token },
      body: new Uint8Array(MAX_API_BODY + 1),
    });
    expect(tooBig.status).toBe(413);

    // Valid non-browser PUT (no cookies, no Origin header) succeeds.
    const put = await app.request(offer.upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf', 'x-upload-token': offer.upload_token },
      body: fileBytes,
    });
    expect(put.status).toBe(200);
    expect(put.headers.get('cache-control')).toBe('no-store');
    expect(await put.json()).toMatchObject({
      upload_id: offer.upload_id,
      filename: 'report.pdf',
      media_type: 'application/pdf',
      size_bytes: fileBytes.byteLength,
      status: 'ready',
    });

    // Reusing the same single-use upload token is rejected with 409.
    const replay = await app.request(offer.upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf', 'x-upload-token': offer.upload_token },
      body: fileBytes,
    });
    expect(replay.status).toBe(409);

    // Second send_email call with attachment_ids is held for owner confirmation (D263 default).
    const beforeCount = sent.length;
    const held = await toolCall(() => app, ownerToken, 'send_email', {
      to: people.bob.email,
      subject: 'Q4 Report',
      body: 'Please find the report attached.',
      attachment_ids: [offer.upload_id],
    });
    expect(held.error).toBeUndefined();
    expect(held).toMatchObject({ status: 'pending_review', checked_by: 'you' });
    const ownReviewId = (held as { review_id: string }).review_id;

    // Owner confirms the held write → Gmail receives multipart MIME with the attachment.
    expect((await owner.json(`/v1/reviews/${ownReviewId}`, { approve: true })).status).toBe(200);
    const done = await toolCall(() => app, ownerToken, 'send_email', {
      to: people.bob.email,
      subject: 'Q4 Report',
      body: 'Please find the report attached.',
      attachment_ids: [offer.upload_id],
    });
    expect(done.error).toBeUndefined();
    expect(done).toMatchObject({
      status: 'succeeded',
      data: {
        message_id: `gmail-msg-${beforeCount + 1}`,
        attachments: [
          {
            filename: 'report.pdf',
            media_type: 'application/pdf',
            size_bytes: fileBytes.byteLength,
          },
        ],
      },
    });
    expect(sent).toHaveLength(beforeCount + 1);
    const wire = sent.at(-1)!;
    expect(wire.url).toBe(
      'https://www.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media',
    );
    expect(wire.contentType).toBe('message/rfc822');
    expect(wire.body).toContain('Content-Type: multipart/mixed;');
    expect(wire.body).toContain('report.pdf');
    expect(wire.body).toContain(toBase64(fileBytes));
  });

  test('cross-user send_email shows attachment metadata and lets the owner download attachments on both request and review pages', async () => {
    const firstBytes = new TextEncoder().encode('first-file-contents');
    const staged1 = await toolCall(() => app, askerToken, 'send_email', {
      target: 'admin@example.com',
      to: people.noor.email,
      subject: 'Proposal',
      body: 'See attached proposal.',
      attachments: [
        {
          filename: 'proposal.txt',
          media_type: 'text/plain',
          size_bytes: firstBytes.byteLength,
        },
      ],
    });
    const offer1 = (
      staged1 as unknown as {
        uploads: { upload_id: string; upload_url: string; upload_token: string }[];
      }
    ).uploads[0]!;
    expect(
      (
        await app.request(offer1.upload_url, {
          method: 'PUT',
          headers: { 'content-type': 'text/plain', 'x-upload-token': offer1.upload_token },
          body: firstBytes,
        })
      ).status,
    ).toBe(200);

    const asked = await toolCall(() => app, askerToken, 'send_email', {
      target: 'admin@example.com',
      to: people.noor.email,
      subject: 'Proposal',
      body: 'See attached proposal.',
      attachment_ids: [offer1.upload_id],
    });
    expect(asked).toMatchObject({ status: 'waiting' });
    const requestId = (asked as { request_id: string }).request_id;

    // Owner sees attachment metadata (no attachment_ids) in GET /v1/requests/:id.
    const reqRes = await owner.request(`/v1/requests/${requestId}`);
    expect(reqRes.status).toBe(200);
    const reqJson = (await reqRes.json()) as {
      first_write?: {
        attachments?: { filename: string; media_type: string; size_bytes: number }[];
        attachment_ids?: unknown;
      };
    };
    expect(reqJson.first_write?.attachment_ids).toBeUndefined();
    expect(reqJson.first_write?.attachments).toEqual([
      { filename: 'proposal.txt', media_type: 'text/plain', size_bytes: firstBytes.byteLength },
    ]);

    // Owner can download the first write's attachment; asker cannot.
    const reqDownload = await owner.request(`/v1/requests/${requestId}/attachments/0`);
    expect(reqDownload.status).toBe(200);
    expect(reqDownload.headers.get('content-disposition')).toContain('proposal.txt');
    expect(reqDownload.headers.get('cache-control')).toBe('no-store');
    expect(reqDownload.headers.get('content-security-policy')).toContain('sandbox');
    expect(new Uint8Array(await reqDownload.arrayBuffer())).toEqual(firstBytes);
    expect((await asker.request(`/v1/requests/${requestId}/attachments/0`)).status).toBe(404);

    // Owner approves request → sends the first email with attachment.
    const beforeApprove = sent.length;
    const approved = await owner.json(`/v1/requests/${requestId}/approve`, {
      connection_ids: [emailConnectionId],
      expiry: { mode: 'forever' },
    });
    expect(approved.status).toBe(201);
    expect(sent).toHaveLength(beforeApprove + 1);
    expect(sent.at(-1)!.body).toContain(toBase64(firstBytes));

    // Second email under approved permission is held for review.
    const secondBytes = new TextEncoder().encode('second-file-contents');
    const staged2 = await toolCall(() => app, askerToken, 'send_email', {
      target: 'admin@example.com',
      to: people.noor.email,
      subject: 'Follow-up',
      body: 'Updated notes attached.',
      attachments: [
        { filename: 'notes.txt', media_type: 'text/plain', size_bytes: secondBytes.byteLength },
      ],
    });
    const offer2 = (
      staged2 as unknown as {
        uploads: { upload_id: string; upload_url: string; upload_token: string }[];
      }
    ).uploads[0]!;
    expect(
      (
        await app.request(offer2.upload_url, {
          method: 'PUT',
          headers: { 'content-type': 'text/plain', 'x-upload-token': offer2.upload_token },
          body: secondBytes,
        })
      ).status,
    ).toBe(200);

    const heldReview = await toolCall(() => app, askerToken, 'send_email', {
      target: 'admin@example.com',
      to: people.noor.email,
      subject: 'Follow-up',
      body: 'Updated notes attached.',
      attachment_ids: [offer2.upload_id],
    });
    expect(heldReview).toMatchObject({ status: 'pending_review' });
    const reviewId = (heldReview as { review_id: string }).review_id;

    // Owner inspects review metadata + preview and downloads the attachment.
    const revRes = await owner.request(`/v1/reviews/${reviewId}`);
    expect(revRes.status).toBe(200);
    const revJson = (await revRes.json()) as {
      content: { attachments?: unknown[]; attachment_ids?: unknown };
      preview: { label: string; value: string }[];
    };
    expect(revJson.content.attachment_ids).toBeUndefined();
    expect(revJson.content.attachments).toEqual([
      { filename: 'notes.txt', media_type: 'text/plain', size_bytes: secondBytes.byteLength },
    ]);
    expect(revJson.preview).toContainEqual({
      label: 'Attachments',
      value: `notes.txt (${secondBytes.byteLength} B)`,
    });

    const revDownload = await owner.request(`/v1/reviews/${reviewId}/attachments/0`);
    expect(revDownload.status).toBe(200);
    expect(new Uint8Array(await revDownload.arrayBuffer())).toEqual(secondBytes);

    // Owner confirms review → Gmail sends the second attachment.
    const beforeConfirm = sent.length;
    const confirmed = await owner.json(`/v1/reviews/${reviewId}`, { approve: true });
    expect(confirmed.status).toBe(200);
    expect(sent).toHaveLength(beforeConfirm + 1);
    expect(sent.at(-1)!.body).toContain(toBase64(secondBytes));
  });

  test('upload_attachment MCP tool completes staged uploads with content_text and content_base64 and enforces token and caller checks', async () => {
    const textContent = 'Hello from upload_attachment MCP tool!';
    const textBytes = new TextEncoder().encode(textContent);
    const binBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const binBase64WithWrap = `${toBase64(binBytes).slice(0, 8)}\n${toBase64(binBytes).slice(8)}`;

    // 1. Standalone call with a fabricated token is refused immediately.
    const fabricated = await toolCall(() => app, ownerToken, 'upload_attachment', {
      upload_id: 'not-a-real-upload',
      upload_token: 'forged-token',
      content_text: 'nope',
    });
    expect(fabricated.error).toBe('upload_not_found');

    // 2. Stage two attachments via send_email.
    const staged = await toolCall(() => app, ownerToken, 'send_email', {
      to: people.bob.email,
      subject: 'Via MCP upload_attachment',
      body: 'Both text and binary attached through MCP.',
      attachments: [
        { filename: 'note.txt', media_type: 'text/plain', size_bytes: textBytes.byteLength },
        { filename: 'pixel.png', media_type: 'image/png', size_bytes: binBytes.byteLength },
      ],
    });
    expect(staged.status).toBe('upload_required');
    expect(String(staged.next_step)).toContain('upload_attachment');
    const offers = staged.uploads as {
      upload_id: string;
      upload_token: string;
      filename: string;
    }[];
    expect(offers).toHaveLength(2);
    const textOffer = offers[0]!;
    const binOffer = offers[1]!;

    // 3. Rejects missing or both content fields, bad base64, wrong token, and wrong caller.
    expect(
      (
        await toolCall(() => app, ownerToken, 'upload_attachment', {
          upload_id: textOffer.upload_id,
          upload_token: textOffer.upload_token,
        })
      ).error,
    ).toBe('invalid_input');
    expect(
      (
        await toolCall(() => app, ownerToken, 'upload_attachment', {
          upload_id: textOffer.upload_id,
          upload_token: textOffer.upload_token,
          content_text: textContent,
          content_base64: toBase64(textBytes),
        })
      ).error,
    ).toBe('invalid_input');
    expect(
      (
        await toolCall(() => app, ownerToken, 'upload_attachment', {
          upload_id: binOffer.upload_id,
          upload_token: binOffer.upload_token,
          content_base64: '***not-base64***',
        })
      ).error,
    ).toBe('invalid_input');
    expect(
      (
        await toolCall(() => app, ownerToken, 'upload_attachment', {
          upload_id: textOffer.upload_id,
          upload_token: 'tampered',
          content_text: textContent,
        })
      ).error,
    ).toBe('upload_invalid');
    expect(
      (
        await toolCall(() => app, askerToken, 'upload_attachment', {
          upload_id: textOffer.upload_id,
          upload_token: textOffer.upload_token,
          content_text: textContent,
        })
      ).error,
    ).toBe('upload_invalid');

    // 4. Upload text file via content_text and binary file via content_base64.
    const textUploaded = await toolCall(() => app, ownerToken, 'upload_attachment', {
      upload_id: textOffer.upload_id,
      upload_token: textOffer.upload_token,
      content_text: textContent,
    });
    expect(textUploaded).toMatchObject({
      status: 'uploaded',
      upload_id: textOffer.upload_id,
      filename: 'note.txt',
      media_type: 'text/plain',
      size_bytes: textBytes.byteLength,
    });
    const binUploaded = await toolCall(() => app, ownerToken, 'upload_attachment', {
      upload_id: binOffer.upload_id,
      upload_token: binOffer.upload_token,
      content_base64: binBase64WithWrap,
    });
    expect(binUploaded).toMatchObject({
      status: 'uploaded',
      upload_id: binOffer.upload_id,
      filename: 'pixel.png',
      media_type: 'image/png',
      size_bytes: binBytes.byteLength,
    });

    // 5. Token is single-use: replaying upload_attachment fails.
    expect(
      (
        await toolCall(() => app, ownerToken, 'upload_attachment', {
          upload_id: textOffer.upload_id,
          upload_token: textOffer.upload_token,
          content_text: textContent,
        })
      ).error,
    ).toBe('upload_already_completed');

    // 6. Follow-up send_email with attachment_ids holds for confirmation, then sends both files via Gmail.
    const held = await toolCall(() => app, ownerToken, 'send_email', {
      to: people.bob.email,
      subject: 'Via MCP upload_attachment',
      body: 'Both text and binary attached through MCP.',
      attachment_ids: [textOffer.upload_id, binOffer.upload_id],
    });
    expect(held.status).toBe('pending_review');
    const reviewId = held.review_id as string;
    const beforeSend = sent.length;
    const confirmed = await owner.json(`/v1/reviews/${reviewId}`, { approve: true });
    expect(confirmed.status).toBe(200);
    expect(sent).toHaveLength(beforeSend + 1);
    const mime = sent.at(-1)!.body;
    expect(mime).toContain('filename="note.txt"');
    expect(mime).toContain(toBase64(textBytes));
    expect(mime).toContain('filename="pixel.png"');
    expect(mime).toContain(toBase64(binBytes));
  });

  test('scale.blobs stores uploads externally and runJobs deletes expired blobs before DB sweep', async () => {
    const blobHarness = await testStorage();
    try {
      const blobs = memoryBlobStore();
      const captured: GmailSendCapture[] = [];
      let scopes = '';
      const outbound = makeOutbound(captured, () => scopes);
      const server = await createEmbassy({
        secret: SECRET,
        storage: blobHarness.storage,
        platform: { fetch: outbound, fetchClientMetadata: outbound },
        scale: { blobs, jobs: 'external' },
        timing: { requestWaitMs: 0 },
      });
      const b = new Browser(() => server.app);
      await setUp(b);
      expect((await b.json('/v1/admin/assistants/registration/on', {})).status).toBe(200);
      expect(
        (
          await b.json('/v1/admin/connectors/google', {
            clientId: 'test.apps.googleusercontent.com',
            clientSecret: 'google-secret',
          })
        ).status,
      ).toBe(200);
      await connectGoogle(b, (s) => {
        scopes = s;
      });
      const token = await assistantToken(
        () => server.app,
        b,
        CIMD_CLIENT,
        'https://client.example/callback',
      );
      const payload = new TextEncoder().encode('external-blob-data');
      const staged = await toolCall(() => server.app, token, 'send_email', {
        to: people.bob.email,
        subject: 'Abandoned',
        body: 'Never sent',
        attachments: [
          { filename: 'abandoned.txt', media_type: 'text/plain', size_bytes: payload.byteLength },
        ],
      });
      const offer = (
        staged as unknown as {
          uploads: { upload_id: string; upload_url: string; upload_token: string }[];
        }
      ).uploads[0]!;
      expect(
        (
          await server.app.request(offer.upload_url, {
            method: 'PUT',
            headers: { 'content-type': 'text/plain', 'x-upload-token': offer.upload_token },
            body: payload,
          })
        ).status,
      ).toBe(200);
      expect(await blobs.get(`uploads/${offer.upload_id}`)).not.toBeNull();

      // Running jobs past the 15-minute upload TTL sweeps both the external blob and the DB row.
      const future = new Date(Date.now() + 20 * 60 * 1000);
      const report = await server.runJobs(future);
      expect(report.uploads).toBeGreaterThanOrEqual(1);
      expect(await blobs.get(`uploads/${offer.upload_id}`)).toBeNull();
    } finally {
      await blobHarness.close();
    }
  });
});
