/** Staged attachment uploads for write capabilities (D271). */
import {
  ConnectorRegistry,
  defineCapability,
  defineConnector,
  MAX_SEND_ATTACHMENT_BYTES,
  MAX_SEND_ATTACHMENTS,
  sendAttachmentSpec,
} from '@embassys/connector-sdk';
import { idOf, memoryBlobStore, type BlobStore, type Id } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  Access,
  AccessEvents,
  Connections,
  MAX_OPEN_UPLOADS_PER_USER,
  Permissions,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_TTL_MS,
  type StagedUploadOffer,
} from '../../src/index.ts';
import { asker, inOrder, now, people, setNow, storage, vault } from './harness.ts';

interface ReceivedSend {
  to: string;
  body: string;
  attachments: { filename: string; mediaType: string; sizeBytes: number; bytes: Uint8Array }[];
}

function makeUploadFixture(opts: { blobs?: BlobStore; enableUploads?: boolean } = {}) {
  const received: ReceivedSend[] = [];
  const sendWithUploads = defineCapability({
    id: 'test.email.send',
    toolName: 'test_email_send',
    kind: 'email',
    effect: 'write',
    title: 'Send email',
    description: 'Sends email with optional attachments',
    input: z
      .object({
        to: z.string(),
        body: z.string(),
        attachments: z.array(sendAttachmentSpec).min(1).max(MAX_SEND_ATTACHMENTS).optional(),
        attachment_ids: z.array(z.string().min(1)).min(1).max(MAX_SEND_ATTACHMENTS).optional(),
      })
      .refine((v) => !(v.attachments && v.attachment_ids), {
        message: 'pass either attachments or attachment_ids',
      }),
    output: z.object({
      id: z.string(),
      attachments: z
        .array(z.object({ filename: z.string(), media_type: z.string(), size_bytes: z.number() }))
        .optional(),
    }),
    uploads: {
      requestField: 'attachments',
      idsField: 'attachment_ids',
      maxFiles: MAX_SEND_ATTACHMENTS,
      maxTotalBytes: MAX_SEND_ATTACHMENT_BYTES,
    },
    approval: {
      rule: { match: 'recipients', to: 'to' },
      asks: 'wants to send email',
      purpose: 'Send email',
    },
    run: async (context, input) => {
      const attachments: ReceivedSend['attachments'] = [];
      for (const u of context.uploads ?? []) {
        attachments.push({
          filename: u.filename,
          mediaType: u.mediaType,
          sizeBytes: u.sizeBytes,
          bytes: await u.content(),
        });
      }
      received.push({ to: input.to, body: input.body, attachments });
      return {
        id: `msg-${received.length}`,
        ...(attachments.length > 0
          ? {
              attachments: attachments.map((a) => ({
                filename: a.filename,
                media_type: a.mediaType,
                size_bytes: a.sizeBytes,
              })),
            }
          : {}),
      };
    },
  });

  const connector = defineConnector({
    id: 'mailfake',
    displayName: 'MailFake',
    kinds: ['email'],
    settings: z.object({ id: z.string() }),
    auth: {
      type: 'oauth2',
      authorizeUrl: ({ state }) => `https://provider.example/auth?state=${state}`,
      exchange: async () => ({
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: new Date('2026-10-18T12:00:00Z'),
        scopes: [],
      }),
      refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] }),
      identify: async () => ({ subject: 'acct-mail', label: 'owner@example.com' }),
    },
    capabilities: [sendWithUploads],
  });

  const registry = new ConnectorRegistry().add(connector, { id: 'x' });
  const connections = new Connections({
    store: storage.system.connections,
    registry,
    vault,
    publicUrl: 'https://tenant.example',
    fetch: () => Promise.reject(new Error('no network')),
    now: () => now,
  });
  let isActive = true;
  const permissions = new Permissions({
    store: storage.system.permissions,
    atomic: storage,
    actions: storage.system.actions,
    ...(opts.enableUploads === false ? {} : { uploads: storage.system.attachmentUploads }),
    ...(opts.blobs ? { blobs: opts.blobs } : {}),
    vault,
    access: new Access({
      events: new AccessEvents({
        accessLog: inOrder(storage.system.accessLog, () => now),
        audit: storage.system.audit,
      }),
      registry,
      connections,
      fetch: () => Promise.reject(new Error('no network')),
      now: () => now,
    }),
    connections,
    people,
    assistantActive: async () => isActive,
    waitMs: 0,
    now: () => now,
  });

  const connectOwner = async () => {
    const url = new URL(await connections.start(idOf('user', 'owner'), 'mailfake'));
    return connections.complete(
      idOf('user', 'owner'),
      'mailfake',
      url.searchParams.get('state')!,
      'good',
    );
  };

  return {
    permissions,
    received,
    connectOwner,
    setActive: (v: boolean) => {
      isActive = v;
    },
  };
}

describe('staged attachment uploads', () => {
  test('full DB-chunk lifecycle including multi-chunk (>256 KiB), owner preview download, send, byte deletion, and idempotent polling', async () => {
    const { permissions, received, connectOwner } = makeUploadFixture();
    await connectOwner();

    // 300 KiB payload exercises multiple 256 KiB vault-sealed DB chunks.
    const bigBytes = new Uint8Array(UPLOAD_CHUNK_BYTES + 44_000);
    for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 17) & 0xff;

    const staged = await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'Report attached',
        attachments: [
          { filename: 'report.pdf', media_type: 'application/pdf', size_bytes: bigBytes.length },
        ],
      },
    });
    expect(staged.status).toBe('upload_required');
    const offer = (staged as { status: 'upload_required'; uploads: StagedUploadOffer[] })
      .uploads[0]!;
    expect(offer.filename).toBe('report.pdf');
    expect(offer.mediaType).toBe('application/pdf');
    expect(offer.expectedBytes).toBe(bigBytes.length);

    const completed = await permissions.completeUpload(offer.uploadId, offer.token, bigBytes);
    expect(completed.sizeBytes).toBe(bigBytes.length);
    expect(completed.sha256).toMatch(/^[0-9a-f]{64}$/);
    const storedChunks = await storage.system.attachmentUploads.getChunks(offer.uploadId);
    expect(storedChunks?.length).toBe(2);

    // Second call with attachment_ids holds the first write under a new permission request.
    const held = await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'Report attached',
        attachment_ids: [offer.uploadId],
      },
    });
    expect(held).toMatchObject({ status: 'waiting', created: true });
    const requestId = (held as { status: 'waiting'; request: { id: Id<'permission'> } }).request.id;

    // Owner sees attachment metadata (never raw attachment_ids) and can download the file to inspect.
    const [firstWrite] = await permissions.writes(idOf('user', 'owner'), requestId);
    expect(firstWrite?.input).toEqual({
      to: 'bob@example.com',
      body: 'Report attached',
      attachments: [
        { filename: 'report.pdf', media_type: 'application/pdf', size_bytes: bigBytes.length },
      ],
    });
    const inspected = await permissions.requestWriteAttachment(idOf('user', 'owner'), requestId, 0);
    expect(inspected.filename).toBe('report.pdf');
    expect(inspected.mimeType).toBe('application/pdf');
    expect(inspected.content).toEqual(bigBytes);

    // Non-owner cannot download the held attachment.
    await expect(
      permissions.requestWriteAttachment(idOf('user', 'asker'), requestId, 0),
    ).rejects.toMatchObject({ reason: 'not_found' });

    // Owner approves → provider runs with verified bytes and chunks are deleted immediately.
    await permissions.approve(idOf('user', 'owner'), requestId);
    expect(received).toHaveLength(1);
    expect(received[0]!.attachments).toHaveLength(1);
    expect(received[0]!.attachments[0]!.bytes).toEqual(bigBytes);
    expect(await storage.system.attachmentUploads.getChunks(offer.uploadId)).toBeNull();

    // Polling with the same attachment_ids stays idempotent and does not re-send.
    const polled = await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'Report attached',
        attachment_ids: [offer.uploadId],
      },
    });
    expect(polled).toMatchObject({
      status: 'succeeded',
      result: {
        output: {
          id: 'msg-1',
          attachments: [
            { filename: 'report.pdf', media_type: 'application/pdf', size_bytes: bigBytes.length },
          ],
        },
      },
    });
    expect(received).toHaveLength(1);

    // Reusing the same upload_id in a *different* email is rejected.
    await expect(
      permissions.call({
        caller: asker,
        target: 'olive',
        capability: 'test.email.send',
        input: {
          to: 'bob@example.com',
          body: 'Different body',
          attachment_ids: [offer.uploadId],
        },
      }),
    ).rejects.toMatchObject({ reason: 'upload_already_used' });
  });

  test('later write review exposes attachment metadata, allows download, and deletes bytes on refuse', async () => {
    const { permissions, received, connectOwner } = makeUploadFixture();
    await connectOwner();

    // First write without attachments to establish the permission.
    const first = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: { to: 'bob@example.com', body: 'first' },
    })) as { status: 'waiting'; request: { id: Id<'permission'> } };
    await permissions.approve(idOf('user', 'owner'), first.request.id);

    const payload = new TextEncoder().encode('hello attachment');
    const staged = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'second',
        attachments: [
          { filename: 'note.txt', media_type: 'text/plain', size_bytes: payload.length },
        ],
      },
    })) as { status: 'upload_required'; uploads: StagedUploadOffer[] };
    const offer = staged.uploads[0]!;
    await permissions.completeUpload(offer.uploadId, offer.token, payload);

    const reviewOutcome = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'second',
        attachment_ids: [offer.uploadId],
      },
    })) as { status: 'pending_review'; action: { id: Id<'action'> } };
    expect(reviewOutcome.status).toBe('pending_review');

    const review = await permissions.review(idOf('user', 'owner'), reviewOutcome.action.id);
    expect(review.input).toEqual({
      to: 'bob@example.com',
      body: 'second',
      attachments: [{ filename: 'note.txt', media_type: 'text/plain', size_bytes: payload.length }],
    });
    const file = await permissions.reviewWriteAttachment(
      idOf('user', 'owner'),
      reviewOutcome.action.id,
      0,
    );
    expect(file.filename).toBe('note.txt');
    expect(file.content).toEqual(payload);

    await permissions.refuse(idOf('user', 'owner'), reviewOutcome.action.id);
    expect(await storage.system.attachmentUploads.getChunks(offer.uploadId)).toBeNull();
    expect(received).toHaveLength(1);
  });

  test('external BlobStore stores sealed bytes outside DB and sweepExpiredUploads cleans them up', async () => {
    const blobs = memoryBlobStore();
    const { permissions, received, connectOwner } = makeUploadFixture({ blobs });
    await connectOwner();

    const payload = new TextEncoder().encode('stored in s3');
    const staged = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'via blob store',
        attachments: [
          { filename: 'doc.txt', media_type: 'text/plain', size_bytes: payload.length },
        ],
      },
    })) as { status: 'upload_required'; uploads: StagedUploadOffer[] };
    const offer = staged.uploads[0]!;
    await permissions.completeUpload(offer.uploadId, offer.token, payload);

    // Bytes live in BlobStore, not DB chunks.
    expect(await storage.system.attachmentUploads.getChunks(offer.uploadId)).toBeNull();
    expect(await blobs.get(`uploads/${offer.uploadId}`)).not.toBeNull();

    // Expire another unused upload and verify sweepExpiredUploads removes its blob.
    const staged2 = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'abandoned',
        attachments: [
          { filename: 'tmp.txt', media_type: 'text/plain', size_bytes: payload.length },
        ],
      },
    })) as { status: 'upload_required'; uploads: StagedUploadOffer[] };
    const offer2 = staged2.uploads[0]!;
    await permissions.completeUpload(offer2.uploadId, offer2.token, payload);
    expect(await blobs.get(`uploads/${offer2.uploadId}`)).not.toBeNull();

    // Attach & send the first upload before advancing clock.
    const held = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: { to: 'bob@example.com', body: 'via blob store', attachment_ids: [offer.uploadId] },
    })) as { status: 'waiting'; request: { id: Id<'permission'> } };
    await permissions.approve(idOf('user', 'owner'), held.request.id);
    expect(received[0]!.attachments[0]!.bytes).toEqual(payload);
    expect(await blobs.get(`uploads/${offer.uploadId}`)).toBeNull();

    // Advance past expiry and sweep external blobs.
    setNow(new Date(now.getTime() + UPLOAD_TTL_MS + 1_000));
    const swept = await permissions.sweepUploads(now);
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await blobs.get(`uploads/${offer2.uploadId}`)).toBeNull();
  });

  test('enforces single-use tokens, ownership, size/quota caps, disconnected assistants, and cleanup on deny', async () => {
    const { permissions, connectOwner, setActive } = makeUploadFixture();
    await connectOwner();

    const body = new TextEncoder().encode('12345');
    const staged = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: {
        to: 'bob@example.com',
        body: 'hi',
        attachments: [{ filename: 'a.txt', media_type: 'text/plain', size_bytes: 5 }],
      },
    })) as { status: 'upload_required'; uploads: StagedUploadOffer[] };
    const offer = staged.uploads[0]!;

    // Calling with attachment_ids before uploading fails with upload_incomplete.
    await expect(
      permissions.call({
        caller: asker,
        target: 'olive',
        capability: 'test.email.send',
        input: { to: 'bob@example.com', body: 'hi', attachment_ids: [offer.uploadId] },
      }),
    ).rejects.toMatchObject({ reason: 'upload_incomplete' });

    // Forged token or mismatched uploadId is refused.
    await expect(
      permissions.completeUpload(offer.uploadId, 'not-a-token', body),
    ).rejects.toMatchObject({ reason: 'upload_invalid' });
    await expect(
      permissions.completeUpload(idOf('upload', 'other'), offer.token, body),
    ).rejects.toMatchObject({ reason: 'upload_invalid' });

    // Empty body or exceeding declared size_bytes is refused.
    await expect(
      permissions.completeUpload(offer.uploadId, offer.token, new Uint8Array(0)),
    ).rejects.toMatchObject({ reason: 'upload_empty' });
    await expect(
      permissions.completeUpload(offer.uploadId, offer.token, new Uint8Array(6)),
    ).rejects.toMatchObject({ reason: 'upload_too_large' });

    // Disconnected assistant cannot complete upload.
    setActive(false);
    await expect(
      permissions.completeUpload(offer.uploadId, offer.token, body),
    ).rejects.toMatchObject({ reason: 'credential_inactive' });
    setActive(true);

    // Complete upload once; second attempt with same token fails.
    await permissions.completeUpload(offer.uploadId, offer.token, body);
    await expect(
      permissions.completeUpload(offer.uploadId, offer.token, body),
    ).rejects.toMatchObject({ reason: 'upload_already_completed' });

    // Another client or user cannot reference this upload.
    await expect(
      permissions.call({
        caller: { userId: asker.userId, clientId: 'other-agent' },
        target: 'olive',
        capability: 'test.email.send',
        input: { to: 'bob@example.com', body: 'hi', attachment_ids: [offer.uploadId] },
      }),
    ).rejects.toMatchObject({ reason: 'upload_not_found' });
    await expect(
      permissions.call({
        caller: { userId: idOf('user', 'owner'), clientId: asker.clientId },
        target: 'olive',
        capability: 'test.email.send',
        input: { to: 'bob@example.com', body: 'hi', attachment_ids: [offer.uploadId] },
      }),
    ).rejects.toMatchObject({ reason: 'upload_not_found' });

    // Attaching and denying drops the stored chunks immediately.
    const held = (await permissions.call({
      caller: asker,
      target: 'olive',
      capability: 'test.email.send',
      input: { to: 'bob@example.com', body: 'hi', attachment_ids: [offer.uploadId] },
    })) as { status: 'waiting'; request: { id: Id<'permission'> } };
    await permissions.deny(idOf('user', 'owner'), held.request.id);
    expect(await storage.system.attachmentUploads.getChunks(offer.uploadId)).toBeNull();

    // Open-upload quota is enforced.
    const fiveSpecs = Array.from({ length: 5 }, (_, i) => ({
      filename: `f${i}.txt`,
      media_type: 'text/plain',
      size_bytes: 10,
    }));
    for (let batch = 0; batch < MAX_OPEN_UPLOADS_PER_USER / 5; batch++) {
      const res = await permissions.call({
        caller: asker,
        target: 'olive',
        capability: 'test.email.send',
        input: { to: 'bob@example.com', body: `batch ${batch}`, attachments: fiveSpecs },
      });
      expect(res.status).toBe('upload_required');
    }
    await expect(
      permissions.call({
        caller: asker,
        target: 'olive',
        capability: 'test.email.send',
        input: {
          to: 'bob@example.com',
          body: 'one too many',
          attachments: [{ filename: 'over.txt', media_type: 'text/plain', size_bytes: 10 }],
        },
      }),
    ).rejects.toMatchObject({ reason: 'upload_limit_exceeded' });
  });

  test('refuses staging when upload store is disabled', async () => {
    const { permissions, connectOwner } = makeUploadFixture({ enableUploads: false });
    await connectOwner();
    await expect(
      permissions.call({
        caller: asker,
        target: 'olive',
        capability: 'test.email.send',
        input: {
          to: 'bob@example.com',
          body: 'hi',
          attachments: [{ filename: 'a.txt', media_type: 'text/plain', size_bytes: 5 }],
        },
      }),
    ).rejects.toMatchObject({ reason: 'attachments_not_supported' });
  });
});
