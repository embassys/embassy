/**
 * One person's view of the storage (D116): `Storage.as(userId)` answers
 * only rows that person owns or holds (or checks, for a held read), and
 * changes only those. Every operation is one of the system's own with the
 * person added to its query (`owner_id`, `holder_id`, `user_id`), so the
 * database itself leaves out everyone else's rows. Route modules acting for
 * the signed-in person use it; jobs, sweeps, delivery queues, federation and
 * the core services, which act across people, use `Storage.system`.
 *
 * The arguments are the same shape on every store: the row's ID first, then
 * what changes, then the time. The person is never an argument: they are who
 * the view is for.
 */
import type { AccessLogFilter, AccessLogRecord, AccessUse } from './access-log.ts';
import type { AssistantCredential } from './assistants.ts';
import type { Nickname } from './accounts.ts';
import type {
  Connection,
  ConnectionProduct,
  ConnectionStatus,
  ProductChange,
} from './connections.ts';
import type { DeviceAsk, PushDevice, PushDeviceInput } from './devices.ts';
import type { Action, ActionStatus, Execution } from './executions.ts';
import type { Id } from './ids.ts';
import type {
  AssistantLimit,
  AssistantState,
  OwnAccess,
  Permission,
  SharedAccess,
  ToolSetting,
  PermissionDecision,
} from './permissions.ts';
import type { SavedShareLink, ShareLink } from './share-links.ts';
import type { SystemStorage } from './system.ts';

/** Which side of a permission, a write or the access log the person is on. */
export type Side = 'owner' | 'holder';

export interface ScopedConnections {
  get(id: Id<'connection'>): Promise<Connection | null>;
  list(filter?: { status?: ConnectionStatus }): Promise<Connection[]>;
  remove(id: Id<'connection'>): Promise<Connection | null>;
  products(): Promise<ConnectionProduct[]>;
  updateProduct(
    connectionId: Id<'connection'>,
    kind: string,
    change: ProductChange,
    now: Date,
  ): Promise<ConnectionProduct | null>;
  removeProduct(connectionId: Id<'connection'>, kind: string): Promise<ConnectionProduct | null>;
}

export interface ScopedPermissions {
  /** A request or permission the person owns or holds. */
  get(id: Id<'permission'>): Promise<Permission | null>;
  list(side: Side): Promise<Permission[]>;
  /** How many of their requests wait, unlapsed. */
  pendingCount(now: Date): Promise<number>;
  approve(
    id: Id<'permission'>,
    decision: PermissionDecision,
    now: Date,
  ): Promise<Permission | null>;
  deny(id: Id<'permission'>, now: Date, note?: string | null): Promise<Permission | null>;
  withdraw(id: Id<'permission'>, now: Date): Promise<Permission | null>;
  revoke(id: Id<'permission'>, now: Date, reason?: string | null): Promise<Permission | null>;
  setConnections(
    id: Id<'permission'>,
    connectionIds: Id<'connection'>[],
    now: Date,
  ): Promise<Permission | null>;
  addConnection(
    id: Id<'permission'>,
    connectionId: Id<'connection'>,
    now: Date,
  ): Promise<Permission | null>;
  endSooner(id: Id<'permission'>, validUntil: Date, now: Date): Promise<Permission | null>;
  checkEach(id: Id<'permission'>, now: Date): Promise<Permission | null>;
  shareFewer(id: Id<'permission'>, returnedFields: string[], now: Date): Promise<Permission | null>;
  dropConnection(
    connectionId: Id<'connection'>,
    capabilities: string[],
    now: Date,
  ): Promise<{ narrowed: Id<'permission'>[]; revoked: Id<'permission'>[] }>;
  /** Sets one of their assistants on a permission they hold; false when they hold none such. */
  setAssistant(
    id: Id<'permission'>,
    clientId: string,
    state: AssistantState,
    connectionIds: Id<'connection'>[] | null,
    now: Date,
  ): Promise<boolean>;
  /** Their assistants' exceptions on these permissions, of those they hold. */
  assistants(ids: Id<'permission'>[]): Promise<AssistantLimit[]>;
  /** Their own assistants' settings on their own data, or one assistant's (D187). */
  ownAccess(clientId?: string): Promise<OwnAccess[]>;
  /** Sets one of their assistants on one kind of data on one of their accounts. */
  setOwnAccess(
    clientId: string,
    connectionId: Id<'connection'>,
    kind: string,
    state: AssistantState,
    now: Date,
  ): Promise<void>;
  /** Their tool settings for all their agents and each agent's own, or those for all and one agent's (D263). */
  toolSettings(clientId?: string): Promise<ToolSetting[]>;
  /** Sets one tool on one of their accounts for all their agents (`clientId` null) or one; null removes it. */
  setToolSetting(
    clientId: string | null,
    connectionId: Id<'connection'>,
    tool: string,
    state: AssistantState | null,
    now: Date,
  ): Promise<void>;
  /** Their assistants' settings on what each person shares with them, per kind (D187). */
  sharedAccess(clientId?: string): Promise<SharedAccess[]>;
  /** Sets one of their assistants on what one person shares with them of one kind of data. */
  setSharedAccess(
    clientId: string,
    ownerId: Id<'user'>,
    kind: string,
    state: AssistantState,
    now: Date,
  ): Promise<void>;
}

export interface ScopedActions {
  get(id: Id<'action'>): Promise<Action | null>;
  list(side: Side, status: ActionStatus): Promise<Action[]>;
  /** As the owner, confirms a write; null when it is not theirs to confirm now. */
  start(id: Id<'action'>, now: Date, sealed?: string): Promise<Action | null>;
  /** As the holder, passes a write they check first on to its owner. */
  pass(id: Id<'action'>, now: Date): Promise<Action | null>;
  /** Refuses a write they check now. */
  reject(id: Id<'action'>, now: Date): Promise<Action | null>;
}

export interface ScopedExecutions {
  /** A read the person owns, holds or checks. */
  get(id: Id<'execution'>): Promise<Execution | null>;
  /** The reads held for them to check, still kept at `now`. */
  held(now: Date): Promise<Execution[]>;
  decide(id: Id<'execution'>, approve: boolean, now: Date): Promise<Execution | null>;
}

export interface ScopedAccessLog {
  /** Their own log, as the owner, newest first. */
  list(options?: { limit?: number }): Promise<AccessLogRecord[]>;
  /** What their assistants asked of other people, newest first. */
  asked(options?: { limit?: number }): Promise<AccessLogRecord[]>;
  uses(
    side: Side,
    window: { since: Date; until: Date; permissionId?: Id<'permission' | 'shareLink'> },
  ): Promise<AccessUse[]>;
  page(
    side: Side,
    filter: Omit<AccessLogFilter, 'ownerId' | 'requesterId'> & { counterpart?: Id<'user'> },
  ): Promise<AccessLogRecord[]>;
  lastUses(): Promise<Map<string, Date>>;
  lastUsesOn(ids: Id<'permission'>[]): Promise<Map<string, Date>>;
}

export interface ScopedShareLinks {
  get(id: Id<'shareLink'>): Promise<ShareLink | null>;
  list(): Promise<ShareLink[]>;
  revoke(id: Id<'shareLink'>, now: Date, reason: string | null): Promise<ShareLink | null>;
  dropConnection(
    connectionId: Id<'connection'>,
    capabilities: string[],
    now: Date,
  ): Promise<Id<'shareLink'>[]>;
  save(
    linkId: Id<'shareLink'>,
    nickname: string | null,
    now: Date,
  ): Promise<{ saved: SavedShareLink; created: boolean }>;
  saved(id: Id<'savedShareLink'>): Promise<SavedShareLink | null>;
  listSaved(): Promise<SavedShareLink[]>;
  renameSaved(id: Id<'savedShareLink'>, nickname: string | null): Promise<SavedShareLink | null>;
  removeSaved(id: Id<'savedShareLink'>): Promise<boolean>;
}

export interface ScopedPushDevices {
  save(device: Omit<PushDeviceInput, 'userId'>, at: Date): Promise<PushDevice>;
  list(): Promise<PushDevice[]>;
  remove(id: Id<'pushDevice'>): Promise<PushDevice | null>;
}

export interface ScopedDeviceAsks {
  get(id: Id<'deviceAsk'>, now: Date): Promise<DeviceAsk | null>;
  open(connectionId: Id<'connection'>, now: Date, limit: number): Promise<DeviceAsk[]>;
  answer(
    id: Id<'deviceAsk'>,
    connectionId: Id<'connection'>,
    answer: string,
    now: Date,
  ): Promise<boolean>;
}

export interface ScopedNicknames {
  list(): Promise<Nickname[]>;
  set(targetId: Id<'user'>, nickname: string | null): Promise<void>;
  find(nickname: string): Promise<Id<'user'>[]>;
}

export interface ScopedAssistantCredentials {
  list(): Promise<AssistantCredential[]>;
  get(clientId: string): Promise<AssistantCredential | null>;
  revoke(clientId: string, at: Date): Promise<void>;
  allow(clientId: string): Promise<boolean>;
}

/** What one person may see and change (`Storage.as`). */
export interface ScopedStorage {
  readonly userId: Id<'user'>;
  readonly connections: ScopedConnections;
  readonly permissions: ScopedPermissions;
  readonly actions: ScopedActions;
  readonly executions: ScopedExecutions;
  readonly accessLog: ScopedAccessLog;
  readonly shareLinks: ScopedShareLinks;
  readonly pushDevices: ScopedPushDevices;
  readonly deviceAsks: ScopedDeviceAsks;
  readonly nicknames: ScopedNicknames;
  readonly assistantCredentials: ScopedAssistantCredentials;
  /** Their badge: requests waiting for them and what waits for their check. */
  badge(now: Date): Promise<number>;
}

/** `system` as `me` sees it: each operation with the person added to its query. */
export function scopedStorage(system: SystemStorage, me: Id<'user'>): ScopedStorage {
  const {
    connections,
    permissions,
    actions,
    executions,
    accessLog,
    shareLinks,
    pushDevices,
    deviceAsks,
    nicknames,
    assistantCredentials,
    notifications,
  } = system;
  return {
    userId: me,
    connections: {
      get: (id) => connections.get(id, me),
      list: (filter) => connections.list(me, filter),
      remove: (id) => connections.remove(me, id),
      products: () => connections.products(me),
      updateProduct: (connectionId, kind, change, now) =>
        connections.updateProduct({ ownerId: me, connectionId, kind }, change, now),
      removeProduct: (connectionId, kind) =>
        connections.removeProduct({ ownerId: me, connectionId, kind }),
    },
    permissions: {
      get: (id) => permissions.get(id, me),
      list: (side) => permissions.list(side === 'owner' ? { ownerId: me } : { holderId: me }),
      pendingCount: (now) => permissions.pendingCount(me, now),
      approve: (id, decision, now) => permissions.approve(id, me, decision, now),
      deny: (id, now, note) => permissions.deny(id, me, now, note),
      withdraw: (id, now) => permissions.withdraw(id, me, now),
      revoke: (id, now, reason) => permissions.revoke(id, me, now, reason),
      setConnections: (id, connectionIds, now) =>
        permissions.setConnections(id, me, connectionIds, now),
      addConnection: (id, connectionId, now) =>
        permissions.addConnection(id, me, connectionId, now),
      endSooner: (id, validUntil, now) => permissions.endSooner(id, me, validUntil, now),
      checkEach: (id, now) => permissions.checkEach(id, me, now),
      shareFewer: (id, fields, now) => permissions.shareFewer(id, me, fields, now),
      dropConnection: (connectionId, capabilities, now) =>
        permissions.dropConnection(me, connectionId, capabilities, now),
      setAssistant: (id, clientId, state, connectionIds, now) =>
        permissions.setAssistant(id, clientId, state, connectionIds, now, me),
      assistants: (ids) => permissions.assistants(ids, me),
      ownAccess: (clientId) => permissions.ownAccess(me, clientId),
      setOwnAccess: (clientId, connectionId, kind, state, now) =>
        permissions.setOwnAccess({ userId: me, clientId, connectionId, kind }, state, now),
      toolSettings: (clientId) => permissions.toolSettings(me, clientId),
      setToolSetting: (clientId, connectionId, tool, state, now) =>
        permissions.setToolSetting({ userId: me, clientId, connectionId, tool }, state, now),
      sharedAccess: (clientId) => permissions.sharedAccess(me, clientId),
      setSharedAccess: (clientId, ownerId, kind, state, now) =>
        permissions.setSharedAccess({ userId: me, clientId, ownerId, kind }, state, now),
    },
    actions: {
      get: (id) => actions.get(id, me),
      list: (side, status) =>
        actions.list(side === 'owner' ? { ownerId: me, status } : { holderId: me, status }),
      start: (id, now, sealed) => actions.start(id, me, now, sealed),
      pass: (id, now) => actions.pass(id, me, now),
      reject: (id, now) => actions.reject(id, me, now),
    },
    executions: {
      get: (id) => executions.get(id, me),
      held: (now) => executions.held(me, now),
      decide: (id, approve, now) => executions.decide(id, me, approve, now),
    },
    accessLog: {
      list: (options) => accessLog.list(me, options),
      asked: (options) => accessLog.listAsked(me, options),
      uses: (side, window) =>
        accessLog.uses(me, { ...window, role: side === 'owner' ? 'owner' : 'requester' }),
      page: (side, { counterpart, ...filter }) =>
        accessLog.page({
          ...filter,
          ...(side === 'owner'
            ? { ownerId: me, ...(counterpart ? { requesterId: counterpart } : {}) }
            : { requesterId: me, ...(counterpart ? { ownerId: counterpart } : {}) }),
        }),
      lastUses: () => accessLog.lastUses(me),
      lastUsesOn: (ids) => accessLog.lastUsesOn(ids, me),
    },
    shareLinks: {
      get: (id) => shareLinks.get(id, me),
      list: () => shareLinks.list(me),
      revoke: (id, now, reason) => shareLinks.revoke(id, me, now, reason),
      dropConnection: (connectionId, capabilities, now) =>
        shareLinks.dropConnection(me, connectionId, capabilities, now),
      save: (linkId, nickname, now) => shareLinks.save(me, linkId, nickname, now),
      saved: (id) => shareLinks.saved(id, me),
      listSaved: () => shareLinks.listSaved(me),
      renameSaved: (id, nickname) => shareLinks.renameSaved(id, me, nickname),
      removeSaved: (id) => shareLinks.removeSaved(id, me),
    },
    pushDevices: {
      save: (device, at) => pushDevices.save({ ...device, userId: me }, at),
      list: () => pushDevices.list(me),
      remove: (id) => pushDevices.remove(me, id),
    },
    deviceAsks: {
      get: (id, now) => deviceAsks.get(id, now, me),
      open: (connectionId, now, limit) =>
        deviceAsks.open({ ownerId: me, connectionId }, now, limit),
      answer: (id, connectionId, answer, now) =>
        deviceAsks.answer({ id, ownerId: me, connectionId }, answer, now),
    },
    nicknames: {
      list: () => nicknames.list(me),
      set: (targetId, nickname) => nicknames.set(me, targetId, nickname),
      find: (nickname) => nicknames.find(me, nickname),
    },
    assistantCredentials: {
      list: () => assistantCredentials.list(me),
      get: (clientId) => assistantCredentials.get(me, clientId),
      revoke: (clientId, at) => assistantCredentials.revoke(me, clientId, at),
      allow: (clientId) => assistantCredentials.allow(me, clientId),
    },
    badge: (now) => notifications.badge(me, now),
  };
}
