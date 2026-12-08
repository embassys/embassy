import {
  type DeviceAsk,
  type DeviceAskStore,
  type Id,
  type PushDeliveryStore,
  type PushDevice,
  type PushDeviceStore,
} from '@embassys/storage';
import { and, desc, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm';
import { leaseQueue } from '../lease-queue.ts';
import { type StoreContext } from './context.ts';

export function createDeviceStores({ db, schema, now }: StoreContext): {
  pushDevices: PushDeviceStore;
  deviceAsks: DeviceAskStore;
  pushDeliveries: PushDeliveryStore;
  pushQueue: { nextDue(): Promise<Date | null> };
} {
  const devices = schema.pushDevices;
  const deviceOf = (row: PushDevice): PushDevice => ({
    id: row.id,
    userId: row.userId,
    platform: row.platform,
    appId: row.appId,
    environment: row.environment,
    token: row.token,
    publicKey: row.publicKey,
    authSecret: row.authSecret,
    groups: row.groups,
    locale: row.locale,
    sessionHash: row.sessionHash,
    installId: row.installId,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
  });
  const pushDevices: PushDeviceStore = {
    async save(device, at) {
      // An install now signed in to another account starts anew there.
      await db
        .delete(devices)
        .where(
          and(
            eq(devices.platform, device.platform),
            eq(devices.token, device.token),
            ne(devices.userId, device.userId),
          ),
        );
      const values = { ...device, lastSeenAt: at };
      const changed = now();
      const [row] = await db
        .insert(devices)
        .values({ ...values, createdAt: changed, updatedAt: changed })
        .onConflictDoUpdate({
          target: [devices.platform, devices.token],
          set: { ...values, updatedAt: changed },
        })
        .returning();
      return deviceOf(row!);
    },
    async list(userId) {
      const rows = await db.select().from(devices).where(eq(devices.userId, userId));
      return rows.map(deviceOf);
    },
    async remove(userId, id) {
      const [row] = await db
        .delete(devices)
        .where(and(eq(devices.userId, userId), eq(devices.id, id)))
        .returning();
      return row ? deviceOf(row) : null;
    },
    async removeSession(sessionHash) {
      const rows = await db.delete(devices).where(eq(devices.sessionHash, sessionHash)).returning();
      return rows.map(deviceOf);
    },
  };

  const asks = schema.deviceAsks;
  const askOf = (row: DeviceAsk): DeviceAsk => ({
    id: row.id,
    ownerId: row.ownerId,
    connectionId: row.connectionId,
    capability: row.capability,
    question: row.question,
    publicKey: row.publicKey,
    answer: row.answer,
    holderId: row.holderId,
    clientId: row.clientId,
    permissionId: row.permissionId,
    createdAt: row.createdAt,
    answeredAt: row.answeredAt,
    expiresAt: row.expiresAt,
  });
  const deviceAsks: DeviceAskStore = {
    async add(ask, at) {
      await db.delete(asks).where(lt(asks.expiresAt, at));
      const [row] = await db
        .insert(asks)
        .values({ ...ask, createdAt: at })
        .returning();
      return askOf(row!);
    },
    async get(id, at, ownerId) {
      const [row] = await db
        .select()
        .from(asks)
        .where(
          and(
            eq(asks.id, id),
            gt(asks.expiresAt, at),
            ownerId ? eq(asks.ownerId, ownerId) : undefined,
          ),
        );
      return row ? askOf(row) : null;
    },
    async open({ ownerId, connectionId }, at, limit) {
      const rows = await db
        .select()
        .from(asks)
        .where(
          and(
            eq(asks.ownerId, ownerId),
            eq(asks.connectionId, connectionId),
            isNull(asks.answer),
            gt(asks.expiresAt, at),
          ),
        )
        .orderBy(desc(asks.createdAt))
        .limit(limit);
      return rows.map(askOf);
    },
    async answer({ id, ownerId, connectionId }, answer, at) {
      const rows = await db
        .update(asks)
        .set({ answer, answeredAt: at })
        .where(
          and(
            eq(asks.id, id),
            eq(asks.ownerId, ownerId),
            eq(asks.connectionId, connectionId),
            isNull(asks.answer),
            gt(asks.expiresAt, at),
          ),
        )
        .returning({ id: asks.id });
      return rows.length > 0;
    },
    async withdraw(id) {
      const rows = await db
        .delete(asks)
        .where(and(eq(asks.id, id), isNull(asks.answer)))
        .returning({ id: asks.id });
      return rows.length > 0;
    },
    async removePermission(permissionId) {
      const rows = await db
        .delete(asks)
        .where(eq(asks.permissionId, permissionId))
        .returning({ id: asks.id });
      return rows.length;
    },
  };

  const sends = schema.pushDeliveries;
  const pushQueue = leaseQueue(db, sends);
  const pushDeliveries: PushDeliveryStore = {
    queue: (rows, at) => pushQueue.add(rows, at),
    async claim(at, leaseUntil, limit, ids) {
      if (ids && !ids.length) return [];
      return pushQueue.claim(at, leaseUntil, limit, ids ? inArray(sends.id, ids) : undefined);
    },
    finish: (id, outcome, at) => pushQueue.finish(eq(sends.id, id), at, { outcome }),
    retry: (id, at, outcome) => pushQueue.retry(id, at, { outcome }),
    async drop(notificationId, outcome, at) {
      await pushQueue.finish(
        and(
          eq(sends.notificationId, notificationId),
          eq(sends.action, 'show'),
          eq(sends.attempts, 0),
        )!,
        at,
        { outcome },
      );
    },
    async shown(notificationId) {
      const rows: { deviceId: Id<'pushDevice'> }[] = await db
        .selectDistinct({ deviceId: sends.deviceId })
        .from(sends)
        .where(
          and(
            eq(sends.notificationId, notificationId),
            eq(sends.action, 'show'),
            gt(sends.attempts, 0),
          ),
        )
        .orderBy(sends.deviceId);
      return rows.map((r) => r.deviceId);
    },
  };

  return { pushDevices, deviceAsks, pushDeliveries, pushQueue };
}
