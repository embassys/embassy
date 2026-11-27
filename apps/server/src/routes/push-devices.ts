/**
 * Phone app installs registering for push notifications (the client API's
 * `/v1/push-devices`), from a phone's session only. The provider's token goes
 * to central's push relay, which answers a handle; this server keeps the
 * handle and the device's key, so it can seal what it sends (RFC 8291, D145).
 * With a deployment's own Apple and Google keys it keeps the token (D143).
 */
import { fromB64url } from '@embassys/core';
import type { PushGroup } from '@embassys/storage';
import * as z from 'zod';
import { apiError } from '../api.ts';
import { parseBody, parseValue, uuidOf } from '../errors.ts';
import { sessionHash } from '../hashing.ts';
import { phoneSession } from '../clients.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';

const GROUPS: PushGroup[] = ['needs_you', 'updates'];
/** APNs tokens are hex; FCM tokens are longer and carry `:`, `-` and `_`. */
const TOKEN_PATTERNS = { apns: /^[0-9a-fA-F]+$/, fcm: /^[0-9A-Za-z:_-]+$/ };

const deviceBody = z.strictObject({
  platform: z.enum(['apns', 'fcm']),
  app_id: z.string().max(200),
  environment: z.enum(['development', 'production']),
  token: z
    .string()
    .min(32)
    .max(400)
    .regex(/^[0-9A-Za-z:_-]+$/),
  public_key: z.string().max(120),
  auth_secret: z.string().max(40),
  groups: z
    .array(z.enum(['needs_you', 'updates']))
    .max(2)
    .default(GROUPS),
  locale: z.string().max(16).nullish(),
  install_id: z.uuid().nullish(),
});

/** Base64url key material, or null when it is not. */
function keyBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  try {
    return fromB64url(value);
  } catch {
    return null;
  }
}

/** Whether the key material can seal a notification: an uncompressed P-256 point and 16 bytes. */
async function sealable(
  publicKey: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (publicKey.length !== 65 || publicKey[0] !== 4 || authSecret.length !== 16) return false;
  try {
    await crypto.subtle.importKey(
      'raw',
      publicKey,
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      [],
    );
    return true;
  } catch {
    return false;
  }
}

export const pushDeviceRoutes: RouteModule = (app, { storage, pushDevices, clients }) => {
  // Apps call this on every launch, to register or refresh their install.
  app.post('/v1/push-devices', async (c) => {
    const user = userOf(c);
    const session = phoneSession(c.req.raw.headers, clients);
    if (!session) return apiError(c, 403, 'mobile_session_required');
    const device = await parseBody(c, deviceBody);
    if (!TOKEN_PATTERNS[device.platform].test(device.token))
      return apiError(c, 422, 'invalid_device_token', 'invalid_device_token', {
        platform: device.platform,
      });
    // The deployment's phone apps (D112).
    if (!pushDevices.knows(device.platform, device.app_id)) return apiError(c, 422, 'unknown_app');
    const publicKey = keyBytes(device.public_key);
    if (!publicKey)
      return apiError(c, 422, 'invalid_device_key', 'invalid_device_key', { field: 'public_key' });
    const authSecret = keyBytes(device.auth_secret);
    if (!authSecret)
      return apiError(c, 422, 'invalid_device_key', 'invalid_device_key', {
        field: 'auth_secret',
      });
    if (!(await sealable(publicKey, authSecret))) return apiError(c, 422, 'invalid_device_key');
    // Through central's relay (D145), or a deployment's own keys (D143): a
    // server with neither has nothing to send with.
    if (!pushDevices.sends(device.platform))
      return apiError(c, 503, 'push_relay_unavailable', 'push_relay_unavailable', {
        reason: 'not_configured',
      });
    const kept = await pushDevices.register({
      platform: device.platform,
      appId: device.app_id,
      environment: device.environment,
      // Hex is case-insensitive; an FCM token is not.
      token: device.platform === 'apns' ? device.token.toLowerCase() : device.token,
    });
    if ('refused' in kept)
      return apiError(c, 503, 'push_relay_unavailable', 'push_relay_unavailable', {
        reason: kept.refused,
      });
    const saved = await storage.as(user.userId).pushDevices.save(
      {
        platform: device.platform,
        appId: device.app_id,
        environment: device.environment,
        // The relay's handle, or the token with a deployment's own keys.
        token: kept.token,
        publicKey: device.public_key,
        authSecret: device.auth_secret,
        groups: [...new Set(device.groups)].sort(),
        locale: device.locale ?? null,
        sessionHash: await sessionHash(session),
        installId: device.install_id ?? null,
      },
      new Date(),
    );
    return c.json({ id: saved.id, groups: saved.groups });
  });

  app.delete('/v1/push-devices/:id', async (c) => {
    const user = userOf(c);
    const id = parseValue(uuidOf('pushDevice'), c.req.param('id'));
    const removed = await storage.as(user.userId).pushDevices.remove(id);
    if (!removed) return apiError(c, 404, 'device_not_found');
    await pushDevices.forget([removed.token]);
    return c.body(null, 204);
  });
};
