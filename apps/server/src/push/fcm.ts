/**
 * Firebase Cloud Messaging v1, the Android channel, as Envoy's
 * `envoy_push.fcm`: every message data-only, so the text stays inside the
 * sealed body and Google carries bytes it cannot read; an OAuth2 access token
 * from the service account's signed grant (RFC 7523), reused until it nearly
 * expires; and one endpoint for both environments.
 */
import { b64url } from '@embassys/core';
import { rs256Key, signJwt } from './jwt.ts';
import type { PushFetch, PushResult, PushTarget, SealedPush } from './types.ts';

export const FCM_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_LIFETIME_MS = 50 * 60_000;
/** Registration tokens that will never work again: the app was uninstalled, or the token is another project's. */
const DEAD_ERRORS = new Set(['UNREGISTERED', 'INVALID_ARGUMENT', 'SENDER_ID_MISMATCH']);
/** FCM itself is unavailable or throttling; the same token may work later. */
const RETRY_ERRORS = new Set(['UNAVAILABLE', 'INTERNAL', 'QUOTA_EXCEEDED']);

export interface FcmOptions {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  fetch: PushFetch;
  now?: () => number;
}

/** One data-only message; `data` values must be strings. The sealed body is `e`, as on Apple. */
export function fcmMessage(target: PushTarget, push: SealedPush, now: number) {
  const ttl = Math.max(0, Math.floor((push.expiresAt.getTime() - now) / 1000));
  return {
    message: {
      token: target.token,
      data: { e: b64url(push.sealed), a: push.action, nid: push.collapseId, level: push.level },
      android: {
        collapse_key: push.collapseId,
        ttl: `${ttl}s`,
        // A clear must not wake the screen; an alert or an ask should arrive now.
        priority: push.action === 'clear' ? 'normal' : 'high',
      },
    },
  };
}

/** FCM's own error name, more specific than the status. */
async function errorOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: { status?: string; details?: { '@type'?: string; errorCode?: string }[] };
    };
    for (const detail of body.error?.details ?? [])
      if (detail['@type']?.endsWith('FcmError')) return detail.errorCode || 'unknown';
    return body.error?.status || 'unknown';
  } catch {
    return 'unknown';
  }
}

export class Fcm {
  private readonly options: FcmOptions;
  private key: Promise<CryptoKey> | null = null;
  private token: { value: string; issued: number } | null = null;

  constructor(options: FcmOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** A cached access token, fetched again when stale; null when the exchange fails, which is a retry. */
  private async accessToken(refresh: boolean): Promise<string | null> {
    const now = this.now();
    if (!refresh && this.token && now - this.token.issued < TOKEN_LIFETIME_MS)
      return this.token.value;
    this.key ??= rs256Key(this.options.privateKey);
    const iat = Math.floor(now / 1000);
    const assertion = await signJwt(
      await this.key,
      {},
      {
        iss: this.options.clientEmail,
        scope: SCOPE,
        aud: FCM_TOKEN_URL,
        iat,
        exp: iat + 3600,
      },
    );
    try {
      const response = await this.options.fetch(FCM_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      });
      if (response.status !== 200) return null;
      const value = ((await response.json()) as { access_token?: unknown }).access_token;
      if (typeof value !== 'string' || !value) return null;
      this.token = { value, issued: now };
      return value;
    } catch {
      return null;
    }
  }

  async send(target: PushTarget, push: SealedPush): Promise<PushResult> {
    const body = JSON.stringify(fcmMessage(target, push, this.now()));
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.options.projectId)}/messages:send`;
    let response: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken(attempt > 0);
      if (!token) return { status: 'retry', code: null, reason: 'no_access_token' };
      try {
        response = await this.options.fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body,
        });
      } catch (error) {
        return {
          status: 'retry',
          code: null,
          reason: error instanceof Error ? error.name : 'unreachable',
        };
      }
      if (response.status === 200) return { status: 'delivered', code: 200, reason: null };
      // 401 is our token, not the device: refresh once and try again.
      if (response.status === 401 && attempt === 0) continue;
      break;
    }
    const code = response!.status;
    const error = await errorOf(response!);
    if (code === 404 || DEAD_ERRORS.has(error))
      return { status: 'invalid_device', code, reason: error };
    if (code === 429 || code >= 500 || RETRY_ERRORS.has(error))
      return { status: 'retry', code, reason: error };
    return { status: 'failed', code, reason: error };
  }
}
