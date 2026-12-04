/**
 * The whole database, for the server's own work across people (D116): the
 * scheduled job and its sweeps, the delivery queues, federation, the core
 * services (which check who may do what themselves) and setup. Code acting
 * for one signed-in person uses `Storage.as` instead.
 */
import type { ConnectionStore } from './connections.ts';
import type { AccessLogStore } from './access-log.ts';
import type { NonceStore, SettingsStore, RateLimitStore } from './server.ts';
import type { ReservedUsernameStore, NicknameStore, InviteStore } from './accounts.ts';
import type {
  AgentKeyStore,
  AssistantCredentialStore,
  RemoteAssistantStore,
} from './assistants.ts';
import type { KeyStore } from './keys.ts';
import type { PushDeviceStore, DeviceAskStore } from './devices.ts';
import type { NotificationStore, PushDeliveryStore } from './notifications.ts';
import type { McpSubscriptionStore, McpDeliveryStore } from './mcp-events.ts';
import type { AgentQuestionStore } from './questions.ts';
import type { ShareLinkStore } from './share-links.ts';
import type { PermissionStore } from './permissions.ts';
import type { ActionStore, ExecutionStore } from './executions.ts';
import type { AuditStore } from './audit.ts';
import type { EventOutboxStore } from './outbox.ts';
import type { CleanupStore } from './cleanup.ts';
import type { ContactPreferenceStore } from './contact.ts';
import type { BlockStore } from './blocks.ts';
import type { PeerKeyStore } from './peer-keys.ts';
import type { AttachmentUploadStore } from './uploads.ts';

export interface SystemStorage {
  readonly connections: ConnectionStore;
  readonly accessLog: AccessLogStore;
  readonly nonces: NonceStore;
  readonly reservedUsernames: ReservedUsernameStore;
  readonly remoteAssistants: RemoteAssistantStore;
  readonly assistantCredentials: AssistantCredentialStore;
  readonly agentKeys: AgentKeyStore;
  readonly keys: KeyStore;
  readonly pushDevices: PushDeviceStore;
  readonly deviceAsks: DeviceAskStore;
  readonly notifications: NotificationStore;
  readonly pushDeliveries: PushDeliveryStore;
  readonly mcpSubscriptions: McpSubscriptionStore;
  readonly mcpDeliveries: McpDeliveryStore;
  /** Questions agents ask other people's agents, and their answers (D259). */
  readonly questions: AgentQuestionStore;
  readonly nicknames: NicknameStore;
  readonly shareLinks: ShareLinkStore;
  readonly settings: SettingsStore;
  readonly invites: InviteStore;
  readonly rateLimits: RateLimitStore;
  readonly permissions: PermissionStore;
  readonly actions: ActionStore;
  readonly executions: ExecutionStore;
  readonly audit: AuditStore;
  /** Access-log rows and audit events kept until the storage can record them (D245). */
  readonly eventOutbox: EventOutboxStore;
  readonly cleanup: CleanupStore;
  /** What guests asked not to get, by a hash of their address (D129). */
  readonly contactPreferences: ContactPreferenceStore;
  /** Who each person blocked: people and servers (D144). */
  readonly blocks: BlockStore;
  /** Other servers' keys as first seen, and later ones refused until the admin trusts them (D205). */
  readonly peerKeys: PeerKeyStore;
  /** Staged attachment uploads and their default DB-backed sealed byte chunks. */
  readonly attachmentUploads: AttachmentUploadStore;
}
