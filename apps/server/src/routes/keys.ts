/**
 * A person's root and devices (D198), Embassy's own client API, for the web
 * app and the phone apps acting as devices:
 *
 * - `GET /v1/keys`: the root's public keys and the devices.
 * - `POST /v1/keys/root`: the first device sets the root.
 * - `POST /v1/keys/root/replace`: a device replaces the root with a new
 *   one, everything locked to the old one locked again to it (D207).
 * - `POST /v1/keys/devices`: a device the root vouched for.
 * - `GET /v1/keys/devices/{id}/root`: a device's copy of the secret (Row D).
 * - `DELETE /v1/keys/devices/{id}`: removes a device.
 * - `POST /v1/keys/join`: a passkey or an app's key asks to become a device,
 *   for one the person already has to approve by adding it (D206); `DELETE`
 *   ends the ask. The person's phones are told of it by push (D230).
 *
 * A device is a browser's passkey (`kind: "passkey"`, the default) or a key
 * a phone app keeps in its secure storage (`kind: "app"`, D223), which is no
 * passkey: its `credential_id` is whatever ID the app gave the key.
 * - `POST /v1/keys/sign-in`: an agent's sign-in, on a browser that is not a
 *   device, asks the person's phones to unlock their accounts for it (D231);
 *   `GET` reads the ask, `POST /v1/keys/sign-in/answer` is a device's answer
 *   locked to the browser's one-time key, `DELETE` ends it.
 * - `POST /v1/keys/lock`: locks the person's accounts (D200).
 * - `GET /v1/keys/accounts`: each locked account's key, locked to the root (Row K).
 * - `GET /v1/keys/held`: others' account keys locked to the person's root under permissions they hold (Row H, D202).
 * - `GET /v1/keys/agents`: the person's assistants' public keys.
 * - `POST /v1/keys/agents/{id}/copies`: account keys a device locked to one of them (Row B).
 *
 * The server never sees the secret or the root; see `@embassys/core`'s
 * `KeyChain` and `AccountLocks`, and the wiki's Keys page.
 */
import { AccessError, KeyChainError, type KeyChainRefusal } from '@embassys/core';
import { parseId, type DeviceJoin, type DeviceKey, type Id } from '@embassys/storage';
import * as z from 'zod';
import { ApiError } from '../api.ts';
import { appCallback, phoneSession } from '../clients.ts';
import { sessionHash } from '../hashing.ts';
import { parseBody } from '../errors.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';

const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const device = z.strictObject({
  kind: z.enum(['passkey', 'app']).default('passkey'),
  credential_id: z.string().min(1).max(1024),
  name: z.string().trim().min(1).max(100),
  public_key: key,
  vouch: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  root_copy: z.string().min(1).max(1024),
});
const joinBody = device.pick({ kind: true, credential_id: true, name: true, public_key: true });
const signInBody = z.strictObject({ client_id: z.string().min(1).max(2048), public_key: key });
const signInAnswer = z.strictObject({
  public_key: key,
  // Every account key the person has, locked: at most about 2,000 of them.
  answer: z.string().min(1).max(1_000_000),
});
/** How long an agent's sign-in asks a phone (D231). */
const SIGN_IN_MINUTES = 5;
const rootBody = z.strictObject({ vouch_public_key: key, lock_public_key: key, device });
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const sealed = z.string().min(1).max(1024);
const uuid = z.string().min(1).max(100);
const replaceBody = z.strictObject({
  vouch_public_key: key,
  lock_public_key: key,
  old_vouch: signature,
  devices: z
    .array(z.strictObject({ id: uuid, vouch: signature, root_copy: sealed }))
    .min(1)
    .max(100),
  accounts: z.array(z.strictObject({ connection_id: uuid, account_key: sealed })).max(1000),
  held: z
    .array(z.strictObject({ permission_id: uuid, connection_id: uuid, held_key: sealed }))
    .max(1000),
});
const copiesBody = z.strictObject({
  copies: z
    .array(
      z.strictObject({
        connection_id: z.string().min(1).max(100),
        account_key: z.string().min(1).max(1024),
      }),
    )
    .min(1)
    .max(200),
});

const REFUSED: Record<KeyChainRefusal, 404 | 409 | 422> = {
  root_exists: 409,
  root_missing: 409,
  device_exists: 409,
  keys_changed: 409,
  vouch_invalid: 422,
  passkey_not_found: 422,
  not_found: 404,
};

function refused(error: unknown): never {
  if (error instanceof KeyChainError)
    throw new ApiError(REFUSED[error.reason], error.reason, error.message);
  if (error instanceof AccessError && error.reason === 'root_missing')
    throw new ApiError(409, 'root_missing', error.detail ?? error.message);
  if (error instanceof AccessError && error.reason === 'not_found')
    throw new ApiError(404, 'not_found', error.detail ?? error.message);
  throw error;
}

function deviceOut(row: DeviceKey) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    credential_id: row.credentialId,
    public_key: row.publicKey,
    vouch: row.vouch,
    created_at: row.createdAt.toISOString(),
    used_at: row.usedAt.toISOString(),
  };
}

function joinOut(join: DeviceJoin) {
  return {
    name: join.name,
    kind: join.kind,
    credential_id: join.credentialId,
    public_key: join.publicKey,
    created_at: join.createdAt.toISOString(),
    expires_at: join.expiresAt.toISOString(),
  };
}

function deviceIn(body: z.infer<typeof device>) {
  return {
    kind: body.kind,
    credentialId: body.credential_id,
    name: body.name,
    publicKey: body.public_key,
    vouch: body.vouch,
    rootCopy: body.root_copy,
  };
}

export const keyRoutes: RouteModule = (app, s) => {
  const { keyChain, accountLocks, connections, storage, notifier, clients, auth, publicUrl } = s;
  // The person's phones hear of an ask to join, and of its end (D230).
  const joinChanged = (userId: Id<'user'>, askingSession: string | null = null) =>
    notifier.later(() => notifier.joinChanged(userId, askingSession));

  app.get('/v1/keys', async (c) => {
    const { root, devices, join } = await keyChain.view(userOf(c).userId);
    return c.json({
      root: root
        ? {
            vouch_public_key: root.vouchPublicKey,
            lock_public_key: root.lockPublicKey,
            locked_at: root.lockedAt?.toISOString() ?? null,
            created_at: root.createdAt.toISOString(),
          }
        : null,
      devices: devices.map(deviceOut),
      join: join ? joinOut(join) : null,
    });
  });

  app.post('/v1/keys/join', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, joinBody);
    const join = await keyChain
      .askToJoin(userId, {
        kind: body.kind,
        credentialId: body.credential_id,
        name: body.name,
        publicKey: body.public_key,
      })
      .catch(refused);
    const session = phoneSession(c.req.raw.headers, clients);
    joinChanged(userId, session ? await sessionHash(session) : null);
    return c.json(joinOut(join), 201);
  });

  app.delete('/v1/keys/join', async (c) => {
    const { userId } = userOf(c);
    await keyChain.cancelJoin(userId);
    joinChanged(userId);
    return c.body(null, 204);
  });

  app.post('/v1/keys/root', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, rootBody);
    const added = await keyChain
      .setUp(
        userId,
        { vouchPublicKey: body.vouch_public_key, lockPublicKey: body.lock_public_key },
        deviceIn(body.device),
      )
      .catch(refused);
    joinChanged(userId);
    return c.json(deviceOut(added), 201);
  });

  app.post('/v1/keys/root/replace', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, replaceBody);
    const changed = () =>
      new ApiError(409, 'keys_changed', 'your devices or accounts changed; try again');
    const idOf = <K extends 'deviceKey' | 'connection' | 'permission'>(kind: K, raw: string) => {
      const id = parseId(kind, raw);
      if (!id) throw changed();
      return id;
    };
    await accountLocks
      .replaceRoot(userId, {
        vouchPublicKey: body.vouch_public_key,
        lockPublicKey: body.lock_public_key,
        oldVouch: body.old_vouch,
        devices: body.devices.map((d) => ({
          id: idOf('deviceKey', d.id),
          vouch: d.vouch,
          rootCopy: d.root_copy,
        })),
        accounts: body.accounts.map((a) => ({
          connectionId: idOf('connection', a.connection_id),
          accountKey: a.account_key,
        })),
        held: body.held.map((h) => ({
          permissionId: idOf('permission', h.permission_id),
          connectionId: idOf('connection', h.connection_id),
          heldKey: h.held_key,
        })),
      })
      .catch(refused);
    joinChanged(userId);
    return c.body(null, 204);
  });

  app.post('/v1/keys/devices', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, device);
    const added = await keyChain.addDevice(userId, deviceIn(body)).catch(refused);
    // A device that asked to join and was approved ends its ask.
    joinChanged(userId);
    return c.json(deviceOut(added), 201);
  });

  app.get('/v1/keys/devices/:id/root', async (c) => {
    const { userId } = userOf(c);
    const id = parseId('deviceKey', c.req.param('id'));
    if (!id) throw new ApiError(404, 'not_found', 'no device of yours has that ID');
    return c.json({ root_copy: await keyChain.rootCopy(userId, id).catch(refused) });
  });

  app.delete('/v1/keys/devices/:id', async (c) => {
    const { userId } = userOf(c);
    const id = parseId('deviceKey', c.req.param('id'));
    if (!id) throw new ApiError(404, 'not_found', 'no device of yours has that ID');
    await keyChain.removeDevice(userId, id).catch(refused);
    return c.body(null, 204);
  });

  // An agent's sign-in approved on a phone (D231).
  const signInChanged = (userId: Id<'user'>) =>
    notifier.later(() => notifier.signInChanged(userId));

  app.post('/v1/keys/sign-in', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, signInBody);
    if (!(await accountLocks.lockedRoot(userId)))
      throw new ApiError(409, 'not_locked', 'your accounts have no advanced protection');
    const client = await auth.client(body.client_id, c.req.raw.headers);
    if (!client)
      throw new ApiError(404, 'not_found', 'the app asking for access is not registered');
    const expiresAt = new Date(Date.now() + SIGN_IN_MINUTES * 60_000);
    await storage.system.keys.setSignInAsk({
      userId,
      clientName: client.client_name ?? body.client_id,
      publicKey: body.public_key,
      expiresAt,
    });
    signInChanged(userId);
    const server = encodeURIComponent(publicUrl);
    return c.json(
      {
        expires_at: expiresAt.toISOString(),
        // Opens the ask in the deployment's app on this phone, on a tap.
        apps: clients.mobileApps.map((a) => ({
          platform: a.platform,
          url: `${appCallback(a, 'sign-in')}?server=${server}`,
        })),
      },
      201,
    );
  });

  app.get('/v1/keys/sign-in', async (c) => {
    const ask = await storage.system.keys.signInAsk(userOf(c).userId, new Date());
    return c.json(
      {
        ask: ask
          ? {
              client_name: ask.clientName,
              public_key: ask.publicKey,
              answer: ask.answer,
              expires_at: ask.expiresAt.toISOString(),
            }
          : null,
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  app.post('/v1/keys/sign-in/answer', async (c) => {
    const { userId } = userOf(c);
    const body = await parseBody(c, signInAnswer);
    const kept = await storage.system.keys.answerSignInAsk(
      userId,
      body.public_key,
      body.answer,
      new Date(),
    );
    if (!kept) throw new ApiError(409, 'ask_ended', 'that sign-in is no longer waiting');
    signInChanged(userId);
    return c.body(null, 204);
  });

  app.delete('/v1/keys/sign-in', async (c) => {
    const { userId } = userOf(c);
    await storage.system.keys.removeSignInAsk(userId);
    signInChanged(userId);
    return c.body(null, 204);
  });

  app.post('/v1/keys/lock', async (c) => {
    const { userId } = userOf(c);
    const locked = await connections.lock(userId).catch(refused);
    return c.json({ locked });
  });

  app.get('/v1/keys/accounts', async (c) => {
    const accounts = await accountLocks.accountKeys(userOf(c).userId);
    return c.json({
      accounts: accounts.map((a) => ({ connection_id: a.connectionId, account_key: a.accountKey })),
    });
  });

  // Others' accounts locked to this person's root under live permissions
  // they hold (Row H, D202), for their device to give their agents.
  app.get('/v1/keys/held', async (c) => {
    const held = await accountLocks.heldKeys(userOf(c).userId);
    return c.json(
      {
        held: held.map((h) => ({
          permission_id: h.permissionId,
          connection_id: h.connectionId,
          held_key: h.heldKey,
        })),
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  app.get('/v1/keys/agents', async (c) => {
    const agents = await storage.system.agentKeys.list(userOf(c).userId);
    return c.json({
      agents: agents.map((a) => ({
        id: a.id,
        client_id: a.clientId,
        public_key: a.publicKey,
        created_at: a.createdAt.toISOString(),
        used_at: a.usedAt.toISOString(),
      })),
    });
  });

  app.post('/v1/keys/agents/:id/copies', async (c) => {
    const { userId } = userOf(c);
    const id = parseId('agentKey', c.req.param('id'));
    if (!id) throw new ApiError(404, 'not_found', 'no assistant of yours has that key');
    const body = await parseBody(c, copiesBody);
    const copies = body.copies.map((copy) => {
      const connectionId = parseId('connection', copy.connection_id);
      if (!connectionId)
        throw new ApiError(404, 'not_found', 'no locked account of yours has that ID');
      return { connectionId, accountKey: copy.account_key };
    });
    const added = await accountLocks.addOwnCopies(userId, id, copies).catch(refused);
    return c.json({ added });
  });
};
