/**
 * Staged attachment uploads for write tools such as `send_email` (D271):
 * a write call with attachment metadata mints short-lived, single-use upload
 * slots and vault-sealed tokens; bytes are uploaded out-of-band to
 * `PUT /v1/attachment-upload/:id`, verified against SHA-256 on review and
 * execution, and deleted as soon as the write finishes or expires.
 *
 * When a deployment provides `BlobStore` (`scale.blobs`, such as S3), bytes
 * are sealed with the vault and kept there; otherwise they are split into
 * 256 KiB vault-sealed chunks in the server's own database so every hosting
 * adapter (including Cloudflare D1's 1 MiB statement cap) works out of the box.
 */
import type { ResolvedUpload, UploadSpec } from '@embassys/connector-sdk';
import {
  idOf,
  parseId,
  type AttachmentUpload,
  type AttachmentUploadStore,
  type BlobStore,
  type Id,
} from '@embassys/storage';
import { AccessError } from '../errors.ts';
import { SEALED, uploadClaim, type StagedUploadRef, type UploadClaim } from '../sealed.ts';
import { b64url, fromB64url, type Box, type Vault } from '../vault.ts';
import { sha256, type Clock } from './shared.ts';
import type { Caller, PermissionsOptions } from './types.ts';

/** How long a caller has to upload bytes and attach them to a write. */
export const UPLOAD_TTL_MS = 15 * 60 * 1000;
/** Maximum unattached uploads one user may hold open at once. */
export const MAX_OPEN_UPLOADS_PER_USER = 20;
/** Maximum combined unattached bytes one user may hold open at once (20 MiB). */
export const MAX_OPEN_UPLOAD_BYTES_PER_USER = 20 * 1024 * 1024;
/** Raw byte size per DB chunk (256 KiB raw ≈ 342 KiB sealed base64, safely under D1's 1 MiB cap). */
export const UPLOAD_CHUNK_BYTES = 256 * 1024;

/** Metadata requested by a write call to mint one upload slot. */
export interface RequestedUpload {
  filename: string;
  media_type: string;
  size_bytes: number;
}

/** One upload slot handed back to the caller in an `upload_required` outcome. */
export interface StagedUploadOffer {
  uploadId: Id<'upload'>;
  filename: string;
  mediaType: string;
  expectedBytes: number;
  token: string;
  expiresAt: Date;
}

/** A completed upload's receipt as `PUT /v1/attachment-upload/:id` answers it. */
export interface CompletedUpload {
  uploadId: Id<'upload'>;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}

/** One resolved upload when `send_email` is called with `attachment_ids`. */
export interface CheckedUpload {
  ref: StagedUploadRef;
  row: AttachmentUpload;
}

const blobKey = (id: Id<'upload'>) => `uploads/${id}`;

type Needs = Pick<PermissionsOptions, 'uploads' | 'blobs' | 'vault' | 'assistantActive'>;

export class Uploads {
  private readonly store: AttachmentUploadStore | undefined;
  private readonly blobs: BlobStore | undefined;
  private readonly vault: Vault;
  private readonly assistantActive: PermissionsOptions['assistantActive'];
  private readonly clock: Clock;
  private readonly tokens: Box<UploadClaim, void>;

  constructor(options: Needs, clock: Clock) {
    this.store = options.uploads;
    this.blobs = options.blobs;
    this.vault = options.vault;
    this.assistantActive = options.assistantActive;
    this.clock = clock;
    this.tokens = options.vault.box(SEALED.attachmentUpload, uploadClaim);
  }

  private requireStore(): AttachmentUploadStore {
    if (!this.store)
      throw new AccessError(
        'attachments_not_supported',
        'staged attachment uploads are not enabled on this server',
      );
    return this.store;
  }

  /** Creates pending upload slots and vault-sealed single-use tokens for a write call. */
  async stage(
    caller: Caller,
    specs: readonly RequestedUpload[],
    spec: UploadSpec,
  ): Promise<StagedUploadOffer[]> {
    const store = this.requireStore();
    if (specs.length === 0 || specs.length > spec.maxFiles)
      throw new AccessError('invalid_input', `at most ${spec.maxFiles} attachments per call`);
    const totalBytes = specs.reduce((sum, s) => sum + s.size_bytes, 0);
    if (totalBytes <= 0 || totalBytes > spec.maxTotalBytes)
      throw new AccessError(
        'upload_too_large',
        `attachments exceed the ${Math.round(spec.maxTotalBytes / (1024 * 1024))} MiB limit`,
      );
    const now = this.clock.now();
    const open = await store.countOpen(caller.userId, now);
    if (
      open.count + specs.length > MAX_OPEN_UPLOADS_PER_USER ||
      open.bytes + totalBytes > MAX_OPEN_UPLOAD_BYTES_PER_USER
    )
      throw new AccessError(
        'upload_limit_exceeded',
        'too many pending attachment uploads; finish or wait for earlier ones to expire',
      );
    const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS);
    const offers: StagedUploadOffer[] = [];
    for (const item of specs) {
      const created = await store.create(
        {
          ownerId: caller.userId,
          clientId: caller.clientId,
          filename: item.filename,
          mediaType: item.media_type,
          expectedBytes: item.size_bytes,
          expiresAt,
        },
        now,
      );
      const token = await this.tokens.seal({
        upload: created.id,
        owner: caller.userId,
        client: caller.clientId,
        maxBytes: item.size_bytes,
        issued: now.getTime(),
      });
      offers.push({
        uploadId: created.id,
        filename: created.filename,
        mediaType: created.mediaType,
        expectedBytes: created.expectedBytes,
        token,
        expiresAt,
      });
    }
    return offers;
  }

  /**
   * Stores raw bytes for one pending upload slot, verified against its
   * vault-sealed single-use token, active assistant, and declared byte cap.
   * When `caller` is given (as from the MCP `upload_attachment` tool), the
   * token must also belong to that authenticated user and assistant.
   */
  async complete(
    uploadId: Id<'upload'>,
    token: string,
    bytes: Uint8Array<ArrayBuffer>,
    caller?: { userId: Id<'user'>; clientId: string },
  ): Promise<CompletedUpload> {
    const store = this.requireStore();
    let claim: UploadClaim;
    try {
      claim = await this.tokens.open(token);
    } catch {
      throw new AccessError('upload_invalid', 'not an upload token this server made');
    }
    if (claim.upload !== uploadId)
      throw new AccessError('upload_invalid', 'upload token does not match this upload');
    if (caller && (claim.owner !== caller.userId || claim.client !== caller.clientId))
      throw new AccessError('upload_invalid', 'upload token does not belong to this caller');
    const now = this.clock.now();
    if (now.getTime() - claim.issued > UPLOAD_TTL_MS)
      throw new AccessError('upload_expired', 'this upload link has expired');
    const ownerId = idOf('user', claim.owner);
    if (this.assistantActive && !(await this.assistantActive(ownerId, claim.client)))
      throw new AccessError('credential_inactive', 'the holder disconnected this assistant');
    const row = await store.get(uploadId);
    if (!row || row.ownerId !== ownerId || row.clientId !== claim.client)
      throw new AccessError('upload_not_found', 'no such pending upload');
    if (row.status !== 'pending')
      throw new AccessError('upload_already_completed', 'this upload already received its bytes');
    if (row.expiresAt <= now)
      throw new AccessError('upload_expired', 'this upload link has expired');
    if (bytes.byteLength === 0)
      throw new AccessError('upload_empty', 'attachment upload body is empty');
    if (bytes.byteLength > claim.maxBytes)
      throw new AccessError(
        'upload_too_large',
        `uploaded ${bytes.byteLength} bytes, above the declared ${claim.maxBytes}-byte limit`,
      );
    const digest = await sha256(bytes);
    await this.writeBytes(uploadId, ownerId, bytes);
    const ready = await store.markReady(
      uploadId,
      { sizeBytes: bytes.byteLength, sha256: digest },
      now,
    );
    if (!ready) {
      await this.deleteBytes(uploadId).catch(() => {});
      throw new AccessError('upload_already_completed', 'this upload already completed or expired');
    }
    return {
      uploadId: ready.id,
      filename: ready.filename,
      mediaType: ready.mediaType,
      sizeBytes: bytes.byteLength,
      sha256: digest,
    };
  }

  /**
   * Resolves upload IDs presented by `caller` on a write call: checks ownership,
   * completion, expiry, deduplication and combined size. Already-attached uploads
   * are returned with their `actionId` so polling the same write stays idempotent.
   */
  async resolveForCall(
    caller: Caller,
    rawIds: readonly string[],
    spec: UploadSpec,
  ): Promise<CheckedUpload[]> {
    const store = this.requireStore();
    if (rawIds.length === 0 || rawIds.length > spec.maxFiles)
      throw new AccessError('invalid_input', `at most ${spec.maxFiles} attachments per call`);
    const seen = new Set<string>();
    const ids: Id<'upload'>[] = [];
    for (const raw of rawIds) {
      const id = parseId('upload', raw);
      if (!id) throw new AccessError('upload_not_found', 'unknown attachment upload id');
      if (seen.has(id))
        throw new AccessError('invalid_input', 'duplicate attachment upload id in call');
      seen.add(id);
      ids.push(id);
    }
    const now = this.clock.now();
    const out: CheckedUpload[] = [];
    let totalBytes = 0;
    for (const id of ids) {
      const row = await store.get(id);
      if (!row || row.ownerId !== caller.userId || row.clientId !== caller.clientId)
        throw new AccessError('upload_not_found', 'no attachment upload of yours has that id');
      if (row.status === 'pending' || row.sizeBytes === null || row.sha256 === null)
        throw new AccessError(
          'upload_incomplete',
          `attachment ${row.filename} has not been uploaded yet`,
        );
      if (row.status === 'ready' && row.expiresAt <= now)
        throw new AccessError('upload_expired', `attachment ${row.filename} expired before use`);
      totalBytes += row.sizeBytes;
      if (totalBytes > spec.maxTotalBytes)
        throw new AccessError(
          'upload_too_large',
          `attachments exceed the ${Math.round(spec.maxTotalBytes / (1024 * 1024))} MiB limit`,
        );
      out.push({
        ref: {
          id: row.id,
          filename: row.filename,
          media_type: row.mediaType,
          size_bytes: row.sizeBytes,
          sha256: row.sha256,
        },
        row,
      });
    }
    return out;
  }

  /** Binds ready uploads to a held write and extends their expiry to match its review window. */
  async bindToAction(
    refs: readonly StagedUploadRef[],
    actionId: Id<'action'>,
    expiresAt: Date,
  ): Promise<void> {
    if (refs.length === 0) return;
    const store = this.requireStore();
    const ids = refs.map((r) => idOf('upload', r.id));
    const ok = await store.attach(ids, actionId, expiresAt, this.clock.now());
    if (!ok)
      throw new AccessError(
        'upload_already_used',
        'an attachment upload was already used by another write or expired',
      );
  }

  /** Reads and verifies one staged upload's bytes against the SHA-256 recorded when held. */
  async readFile(
    ref: StagedUploadRef,
    ownerId: Id<'user'>,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    const id = idOf('upload', ref.id);
    const bytes = await this.readBytes(id, ownerId);
    if (!bytes)
      throw new AccessError('upload_expired', 'the uploaded attachment is no longer available');
    if (bytes.byteLength !== ref.size_bytes || (await sha256(bytes)) !== ref.sha256)
      throw new AccessError(
        'review_content_changed',
        'the uploaded attachment changed since it was staged',
      );
    return { filename: ref.filename, mimeType: ref.media_type, content: bytes };
  }

  /** Resolves a held write's staged uploads into lazy `ResolvedUpload` handles for `RunContext`. */
  toResolved(refs: readonly StagedUploadRef[], ownerId: Id<'user'>): ResolvedUpload[] {
    return refs.map((ref) => ({
      id: ref.id,
      filename: ref.filename,
      mediaType: ref.media_type,
      sizeBytes: ref.size_bytes,
      sha256: ref.sha256,
      content: async () => (await this.readFile(ref, ownerId)).content,
    }));
  }

  /** Deletes stored bytes for finished/refused uploads while keeping metadata rows until expiry. */
  async dropBytes(refs: readonly StagedUploadRef[] | undefined): Promise<void> {
    if (!refs?.length) return;
    for (const ref of refs) {
      await this.deleteBytes(idOf('upload', ref.id)).catch(() => {});
    }
  }

  /** Deletes expired external blobs from `BlobStore` before DB rows are swept. */
  async sweepExternalBlobs(now: Date, limit = 500): Promise<number> {
    if (!this.blobs || !this.store) return 0;
    const ids = await this.store.expiredIds(now, limit);
    for (const id of ids) await this.blobs.delete(blobKey(id)).catch(() => {});
    return ids.length;
  }

  private async writeBytes(
    uploadId: Id<'upload'>,
    ownerId: Id<'user'>,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    if (this.blobs) {
      const sealed = await this.vault.sealBytes(
        bytes,
        SEALED.attachmentUploadBlob.aad({ uploadId, ownerId }),
      );
      await this.blobs.put(blobKey(uploadId), sealed);
      return;
    }
    const store = this.requireStore();
    const chunks: string[] = [];
    for (let offset = 0, seq = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES, seq++) {
      const slice = bytes.subarray(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, bytes.byteLength));
      chunks.push(
        await this.vault.seal(
          b64url(slice),
          SEALED.attachmentUploadChunk.aad({ uploadId, ownerId, seq }),
        ),
      );
    }
    await store.putChunks(uploadId, chunks);
  }

  private async readBytes(
    uploadId: Id<'upload'>,
    ownerId: Id<'user'>,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    if (this.blobs) {
      const sealed = await this.blobs.get(blobKey(uploadId));
      if (!sealed) return null;
      return this.vault.openBytes(sealed, SEALED.attachmentUploadBlob.aad({ uploadId, ownerId }));
    }
    const store = this.requireStore();
    const chunks = await store.getChunks(uploadId);
    if (!chunks || chunks.length === 0) return null;
    const decoded: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    for (let seq = 0; seq < chunks.length; seq++) {
      const b64 = await this.vault.open(
        chunks[seq]!,
        SEALED.attachmentUploadChunk.aad({ uploadId, ownerId, seq }),
      );
      const part = fromB64url(b64);
      decoded.push(part);
      total += part.byteLength;
    }
    const combined = new Uint8Array(total);
    let at = 0;
    for (const part of decoded) {
      combined.set(part, at);
      at += part.byteLength;
    }
    return combined;
  }

  private async deleteBytes(uploadId: Id<'upload'>): Promise<void> {
    if (this.blobs) {
      await this.blobs.delete(blobKey(uploadId));
      return;
    }
    if (this.store) await this.store.deleteChunks(uploadId);
  }
}

/**
 * Replaces `attachment_ids` with attachment metadata `{ filename, media_type, size_bytes }`
 * when presenting a held write's input to review and request pages.
 */
export function presentWriteInput(
  input: Record<string, unknown>,
  uploads: readonly StagedUploadRef[] | undefined,
  idsField = 'attachment_ids',
): Record<string, unknown> {
  if (!uploads?.length) return input;
  const { [idsField]: _, ...rest } = input;
  return {
    ...rest,
    attachments: uploads.map(({ filename, media_type, size_bytes }) => ({
      filename,
      media_type,
      size_bytes,
    })),
  };
}
