/**
 * Every kind of value the core seals with the vault, in one place: what each
 * is bound to (its additional data) and the shape it holds. A value sealed
 * for one purpose, or for one row, never opens as another; and one that
 * opens is checked against its schema before anything reads it.
 *
 * The additional data is exactly the bytes values already stored were sealed
 * with, so changing one here would stop them opening: add a purpose instead.
 */
import { idOf } from '@embassys/storage';
import * as z from 'zod';
import type { SealPurpose } from './vault.ts';

/** The connection a provider token belongs to. */
export interface TokenOwner {
  ownerId: string;
  connector: string;
  subject: string;
}

/** Additional data binding sealed tokens to their row. */
export function tokenContext(row: TokenOwner, kind: 'access' | 'refresh') {
  return `${kind}:${row.ownerId}:${row.connector}:${row.subject}`;
}

/** The write a held input or a receipt belongs to. */
export interface ActionRef {
  permissionId: string;
  key: string;
}

/** A purpose bound to nothing but itself: one additional data for all its values. */
function fixed(name: string, aad: string, text = false): SealPurpose<void> {
  return { name, aad: () => aad, text };
}

export const SEALED = {
  /** A connection's provider access token, as the provider gave it. */
  accessToken: {
    name: 'access token',
    aad: (row: TokenOwner) => tokenContext(row, 'access'),
    text: true,
  },
  /** A connection's provider refresh token. */
  refreshToken: {
    name: 'refresh token',
    aad: (row: TokenOwner) => tokenContext(row, 'refresh'),
    text: true,
  },
  /** A write's input and account while it is held for someone to confirm. */
  writeInput: {
    name: 'held write',
    aad: (action: ActionRef) => `action:${action.permissionId}:${action.key}:input`,
  },
  /** What a write that ran returned. */
  writeReceipt: {
    name: 'write receipt',
    aad: (action: ActionRef) => `action:${action.permissionId}:${action.key}:receipt`,
  },
  /** A download link's token for one attachment (`DOWNLOAD_MS`). */
  attachmentDownload: fixed('download link', 'embassy/attachment-download'),
  /** A single-use upload token minted by a write tool such as `send_email` (D271). */
  attachmentUpload: fixed('upload token', 'embassy/attachment-upload'),
  /** One DB-stored byte chunk of a staged upload, bound to its upload, owner and sequence (D271). */
  attachmentUploadChunk: {
    name: 'upload chunk',
    aad: (chunk: { uploadId: string; ownerId: string; seq: number }) =>
      `embassy/attachment-upload-chunk:${chunk.uploadId}:${chunk.ownerId}:${chunk.seq}`,
    text: true,
  },
  /** An external blob-store payload of a staged upload, bound to its upload and owner (D271). */
  attachmentUploadBlob: {
    name: 'upload blob',
    aad: (blob: { uploadId: string; ownerId: string }) =>
      `embassy/attachment-upload-blob:${blob.uploadId}:${blob.ownerId}`,
  },
  /** A read's page cursor (`./cursor.ts`). */
  cursor: fixed('cursor', 'embassy/cursor'),
  /** A guest's link that declines one request without signing in (D129), bound to the request. */
  declineLink: {
    name: 'decline link',
    aad: (permissionId: string) => `embassy/decline:${permissionId}`,
  },
  /** A guest's link that stops requests to their address (D129). */
  unsubscribeLink: fixed('unsubscribe link', 'embassy/unsubscribe'),
  /** A phone app's sign-in while the person signs in (`/auth/mobile/start`), kept in its `state`. */
  mobileLogin: fixed('phone sign-in', 'embassy/mobile-login'),
  /** The nonce an app's own Sign in with Apple is made with (D250), sealed so nothing is stored for it. */
  appleNonce: fixed('apple nonce', 'embassy/apple-nonce'),
  /** Connecting to central from the admin page (D165), kept in the `state` central sends back. */
  centralConnect: fixed('central connect', 'embassy/central-connect'),
  /**
   * An assistant's private key for one sign-in (D198), carried in the tokens
   * issued to it, bound to the person and the assistant.
   */
  agentKey: {
    name: 'agent key',
    aad: (owner: { userId: string; clientId: string }) =>
      `embassy/agent-key:${owner.userId}:${owner.clientId}`,
  },
  /** A device's copy of the root (Row D, D198), as the device locked it, bound to the person and the device. */
  rootCopy: {
    name: 'root copy',
    aad: (device: { userId: string; credentialId: string }) =>
      `embassy/root-copy:${device.userId}:${device.credentialId}`,
    text: true,
  },
  /** A locked account's key locked to its owner's root (Row K, D200), bound to the account. */
  accountKey: {
    name: 'account key',
    aad: (connectionId: string) => `embassy/account-key:${connectionId}`,
    text: true,
  },
  /** A locked account's key locked to one agent key (Row B, D200), bound to the account, the key and the permission. */
  accountCopy: {
    name: 'account key copy',
    aad: (copy: { connectionId: string; agentKeyId: string; permissionId: string | null }) =>
      `embassy/account-copy:${copy.connectionId}:${copy.agentKeyId}:${copy.permissionId ?? 'own'}`,
    text: true,
  },
  /** An account's key locked to the root of the person a permission is for (Row H, D202), bound to its place. */
  heldKey: {
    name: 'held account key',
    aad: (held: { permissionId: string; connectionId: string; holderId: string }) =>
      `embassy/held-key:${held.permissionId}:${held.connectionId}:${held.holderId}`,
    text: true,
  },
  /** Account keys a device handed an assistant being let in (D201), locked with its code, bound to the person and the assistant. */
  accountHandoff: {
    name: 'account hand-off',
    aad: (owner: { userId: string; clientId: string }) =>
      `embassy/account-handoff:${owner.userId}:${owner.clientId}`,
    text: true,
  },
  /** The data key, sealed by the deploy secret's own key (`./keyring.ts`). */
  dataKey: fixed('data key', 'embassy/data-key', true),
  /** A custom connector's OAuth client credentials, bound to its connector ID. */
  customConnectorClient: {
    name: 'custom connector client',
    aad: (id: string) => `custom-connector/${id}/client`,
  },
  /** An MCP webhook subscription's signing secret, bound to the subscription ID. */
  mcpSubscription: {
    name: 'MCP subscription secret',
    aad: (id: string) => `mcp-subscription:${id}`,
    text: true,
  },
  /** An inter-agent question's text, bound to its question ID (D259). */
  agentQuestion: {
    name: 'agent question',
    aad: (id: string) => `agent-question:${id}`,
    text: true,
  },
  /** An inter-agent answer's text, bound to its question ID and answering client ID (D259). */
  agentAnswer: {
    name: 'agent answer',
    aad: (answer: { id: string; clientId: string }) =>
      `agent-answer:${answer.id}:${answer.clientId}`,
    text: true,
  },
} satisfies Record<string, SealPurpose<never>>;

/** A connected account as calls and results name it. */
const accountRef = z.object({
  // Sealed here, so the account is one this server named.
  id: z.string().transform((id) => idOf('connection', id)),
  connector: z.string(),
  label: z.string(),
});

/** Metadata of one staged attachment bound to a held write (D271). */
export const stagedUploadRef = z.object({
  id: z.string(),
  filename: z.string(),
  media_type: z.string(),
  size_bytes: z.int().min(1),
  sha256: z.string(),
});
export type StagedUploadRef = z.infer<typeof stagedUploadRef>;

/** A write's input, account and optional per-call bindings, as it is held. */
export const writePayload = z.object({
  input: z.record(z.string(), z.unknown()),
  account: z.string().nullable(),
  bindings: z.record(z.string(), z.unknown()).optional(),
  // The agent can list destinations on a protected account. The review cannot.
  destinations: z
    .array(
      z.object({
        account_id: z.string(),
        destination_id: z.string(),
        destination: z.string(),
        primary: z.boolean().optional(),
      }),
    )
    .optional(),
  uploads: z.array(stagedUploadRef).optional(),
});
export type WritePayload = z.infer<typeof writePayload>;

/** What an upload token holds, sealed so only this server reads or makes one (D271). */
export const uploadClaim = z.object({
  upload: z.string(),
  owner: z.string(),
  client: z.string(),
  maxBytes: z.int().min(1),
  issued: z.number(),
});
export type UploadClaim = z.infer<typeof uploadClaim>;

/** What a write that ran returned, sealed in its receipt. */
export const writeReceipt = z.object({ output: z.unknown(), accounts: z.array(accountRef) });
export type WriteReceipt = z.infer<typeof writeReceipt>;

/** What a download link's token holds, sealed so only this server reads or makes one. */
export const downloadClaim = z.object({
  execution: z.string(),
  record: z.int().min(0),
  attachment: z.int().min(0),
  holder: z.string(),
  client: z.string(),
  /** The assistant's sealed key, which opens a locked account it has a copy for (D200). */
  agent: z.string().optional(),
  sha256: z.string(),
  issued: z.number(),
});
export type DownloadClaim = z.infer<typeof downloadClaim>;

/** What a guest's decline link holds: whose request it declines. */
export const declineClaim = z.object({ owner: z.string() });
export type DeclineClaim = z.infer<typeof declineClaim>;

/**
 * What a guest's unsubscribe link holds: the guest, the person whose request
 * the email was about, and the keyed hash of the address it went to, never
 * the address.
 */
export const unsubscribeClaim = z.object({
  guest: z.string(),
  asker: z.string(),
  address: z.string(),
});
export type UnsubscribeClaim = z.infer<typeof unsubscribeClaim>;
