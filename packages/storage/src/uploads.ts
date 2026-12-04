/** Staged attachment uploads for writes such as `send_email`. */
import type { Id } from './ids.ts';

export type AttachmentUploadStatus = 'pending' | 'ready' | 'attached';

/** One staged attachment upload's metadata. */
export interface AttachmentUpload {
  id: Id<'upload'>;
  /** The person whose assistant requested the upload. */
  ownerId: Id<'user'>;
  /** The assistant's OAuth client ID. */
  clientId: string;
  filename: string;
  mediaType: string;
  /** Declared byte limit when the slot was created. */
  expectedBytes: number;
  /** Actual byte size once uploaded; null while pending. */
  sizeBytes: number | null;
  /** Hex SHA-256 of the uploaded bytes; null while pending. */
  sha256: string | null;
  status: AttachmentUploadStatus;
  /** The held write this upload is bound to, once attached; null before. */
  actionId: Id<'action'> | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface NewAttachmentUpload {
  ownerId: Id<'user'>;
  clientId: string;
  filename: string;
  mediaType: string;
  expectedBytes: number;
  expiresAt: Date;
}

/** Stores staged upload metadata and, when no external `BlobStore` is given, sealed byte chunks. */
export interface AttachmentUploadStore {
  create(upload: NewAttachmentUpload, at: Date): Promise<AttachmentUpload>;
  get(id: Id<'upload'>): Promise<AttachmentUpload | null>;
  /** All uploads bound to a held write, in creation order. */
  listByAction(actionId: Id<'action'>): Promise<AttachmentUpload[]>;
  /** Live unattached uploads (`pending` or `ready`) for `ownerId` and their byte budget. */
  countOpen(ownerId: Id<'user'>, now: Date): Promise<{ count: number; bytes: number }>;
  /**
   * Marks a `pending` upload `ready` once its bytes are stored, provided it has
   * not expired or already been completed (single-use). Null otherwise.
   */
  markReady(
    id: Id<'upload'>,
    uploaded: { sizeBytes: number; sha256: string },
    now: Date,
  ): Promise<AttachmentUpload | null>;
  /**
   * Binds `ready` uploads (not expired) to `actionId` and extends their expiry
   * to `expiresAt`. Returns true when every upload was bound (or already bound
   * to the same `actionId`), false otherwise.
   */
  attach(
    ids: readonly Id<'upload'>[],
    actionId: Id<'action'>,
    expiresAt: Date,
    now: Date,
  ): Promise<boolean>;
  /** Stores sealed byte chunks for an upload (used by the default DB blob store). */
  putChunks(uploadId: Id<'upload'>, chunks: readonly string[]): Promise<void>;
  /** Reads the sealed byte chunks in order, or null when none are stored. */
  getChunks(uploadId: Id<'upload'>): Promise<string[] | null>;
  /** Removes the stored byte chunks while keeping the upload metadata row. */
  deleteChunks(uploadId: Id<'upload'>): Promise<void>;
  /** IDs of uploads expired before `now`, for deleting external blobs before sweeping. */
  expiredIds(now: Date, limit: number): Promise<Id<'upload'>[]>;
  /** Deletes upload metadata rows (and cascades their chunks). */
  remove(ids: readonly Id<'upload'>[]): Promise<void>;
}
