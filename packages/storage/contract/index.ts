/**
 * The behavior every `Storage` backend must have, as a test suite. Each
 * backend's tests call `storageContract` with a way to get a fresh database,
 * and run every part; a new backend can run one part at a time while it is
 * written, such as `storageContract.permissions(name, open)`. Each part is
 * in the file of its domain, as the interface is.
 */
import { suite, type StorageHarness, type Suite } from './harness.ts';
import { connections } from './connections.ts';
import { accessLog } from './access-log.ts';
import { nonces, settings, rateLimits } from './server.ts';
import { agentKeys, assistantCredentials, remoteAssistants } from './assistants.ts';
import { keys } from './keys.ts';
import { accounts, nicknames, reservedUsernames, invites } from './accounts.ts';
import { shareLinks } from './share-links.ts';
import { pushDevices, deviceAsks } from './devices.ts';
import { notifications, pushDeliveries } from './notifications.ts';
import { mcpEvents } from './mcp-events.ts';
import { questions } from './questions.ts';
import { permissions } from './permissions.ts';
import { actions, executions } from './executions.ts';
import { audit } from './audit.ts';
import { eventOutbox } from './outbox.ts';
import { atomic } from './atomic.ts';
import { cleanup } from './cleanup.ts';
import { contactPreferences } from './contact.ts';
import { blocks } from './blocks.ts';
import { peerKeys } from './peer-keys.ts';
import { attachmentUploads } from './uploads.ts';
import { scoped } from './scoped.ts';

export { cacheContract } from './cache.ts';
export { blobContract } from './blobs.ts';
export { expectMovedRows, MOVED } from './moved.ts';
export { migrationProblems, migrationsThatBreak } from './migrations.ts';
export { expectOwnLimitsAfter, ownLimitsBefore, type OldLimit } from './agent-access.ts';
export type { StorageHarness } from './harness.ts';
export { OTHER, OWNER, nothing } from './harness.ts';

/** Every part, in the order a full run runs them. */
const parts = {
  accounts,
  connections,
  accessLog,
  nonces,
  assistantCredentials,
  agentKeys,
  keys,
  nicknames,
  shareLinks,
  pushDevices,
  notifications,
  mcpEvents,
  questions,
  pushDeliveries,
  deviceAsks,
  remoteAssistants,
  reservedUsernames,
  settings,
  invites,
  contactPreferences,
  blocks,
  peerKeys,
  attachmentUploads,
  permissions,
  actions,
  executions,
  audit,
  eventOutbox,
  atomic,
  cleanup,
  rateLimits,
  scoped,
};

type Open = () => Promise<StorageHarness>;
type Run = (name: string, open: Open) => void;

export type StorageContract = Run & { readonly [part in keyof typeof parts]: Run };

const each = Object.fromEntries(
  Object.entries(parts).map(([key, part]: [string, (suite: Suite) => void]): [string, Run] => [
    key,
    (name, open) => suite(name, open, [part]),
  ]),
) as Record<keyof typeof parts, Run>;

/** Runs every part of the contract against a backend; `storageContract.<part>` runs one. */
export const storageContract: StorageContract = Object.assign(
  (name: string, open: Open) => suite(name, open, Object.values(parts)),
  each,
);
