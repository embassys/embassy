/**
 * Apple Push Notification service with a token-based connection, as Envoy's
 * `envoy_push.apns`: one ES256 provider token reused for up to 50 minutes
 * (Apple refuses one older than an hour, or refreshed more often than every
 * 20 minutes), the sealed body as `e`, and Apple's reasons sorted into a
 * dead device, a stale token and the rest. Apple speaks HTTP/2 only, so the
 * `fetch` given must too (`http2Fetch` in `@embassys/runtime-node`).
 */
import { b64url } from '@embassys/core';
import { es256Key, signJwt } from './jwt.ts';
import type { PushFetch, PushResult, PushTarget, SealedPush } from './types.ts';

export const APNS_HOSTS = {
  development: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
} as const;
const TOKEN_LIFETIME_MS = 50 * 60_000;
/** Device tokens that will never work again for this topic and environment. */
const DEAD_REASONS = new Set([
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
  'Unregistered',
  'TopicDisallowed',
]);
/** Our provider token, not the device, is at fault; a fresh token may succeed. */
const TOKEN_REASONS = new Set([
  'ExpiredProviderToken',
  'InvalidProviderToken',
  'MissingProviderToken',
]);
const HEX_TOKEN = /^[0-9a-f]{32,200}$/;

export interface ApnsOptions {
  teamId: string;
  keyId: string;
  privateKey: string;
  fetch: PushFetch;
  now?: () => number;
}

/** What Apple shows or wakes the app with: never the text, which stays sealed. */
export function apnsPayload(push: SealedPush): Record<string, unknown> {
  const e = b64url(push.sealed);
  // A background push: the app removes the notification and sets the badge
  // from the sealed body, or answers an ask. Apple sees neither.
  if (push.action === 'clear' || push.level === 'background')
    return { aps: { 'content-available': 1 }, e };
  const aps: Record<string, unknown> = {
    alert: { body: push.fallback },
    'mutable-content': 1,
    'interruption-level': push.level,
  };
  if (push.level !== 'passive') aps.sound = 'default';
  return { aps, e };
}

export class Apns {
  private readonly options: ApnsOptions;
  private key: Promise<CryptoKey> | null = null;
  private token: { value: string; issued: number } | null = null;

  constructor(options: ApnsOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async providerToken(refresh: boolean): Promise<string> {
    const now = this.now();
    if (!refresh && this.token && now - this.token.issued < TOKEN_LIFETIME_MS)
      return this.token.value;
    this.key ??= es256Key(this.options.privateKey);
    const value = await signJwt(
      await this.key,
      { kid: this.options.keyId },
      { iss: this.options.teamId, iat: Math.floor(now / 1000) },
    );
    this.token = { value, issued: now };
    return value;
  }

  async send(target: PushTarget, push: SealedPush): Promise<PushResult> {
    // Hex only: the token is part of the path.
    if (!HEX_TOKEN.test(target.token))
      return { status: 'invalid_device', code: null, reason: 'BadDeviceToken' };
    const background = push.action === 'clear' || push.level === 'background';
    const headers: Record<string, string> = {
      'apns-topic': target.appId,
      'apns-id': push.id,
      'apns-collapse-id': push.collapseId,
      'apns-expiration': String(Math.floor(push.expiresAt.getTime() / 1000)),
      'apns-push-type': background ? 'background' : 'alert',
      'apns-priority': background || push.level === 'passive' ? '5' : '10',
      'content-type': 'application/json',
    };
    const body = JSON.stringify(apnsPayload(push));
    const url = `${APNS_HOSTS[target.environment]}/3/device/${target.token}`;
    let response: Response | null = null;
    let reason = 'unknown';
    for (let attempt = 0; attempt < 2; attempt++) {
      headers.authorization = `bearer ${await this.providerToken(attempt > 0)}`;
      try {
        response = await this.options.fetch(url, { method: 'POST', headers, body });
      } catch (error) {
        return {
          status: 'retry',
          code: null,
          reason: error instanceof Error ? error.name : 'unreachable',
        };
      }
      if (response.status === 200) return { status: 'delivered', code: 200, reason: null };
      reason = await response
        .json()
        .then((answer) => {
          const said = (answer as { reason?: unknown }).reason;
          return typeof said === 'string' && said ? said : 'unknown';
        })
        .catch(() => 'unknown');
      if (response.status === 403 && TOKEN_REASONS.has(reason) && attempt === 0) continue;
      break;
    }
    const code = response!.status;
    if (code === 410 || DEAD_REASONS.has(reason)) return { status: 'invalid_device', code, reason };
    if (code === 429 || code >= 500 || TOKEN_REASONS.has(reason))
      return { status: 'retry', code, reason };
    return { status: 'failed', code, reason };
  }
}
