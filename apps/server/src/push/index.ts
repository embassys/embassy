/**
 * A deployment's own push channel (D143): Apple and Google with the
 * credentials it was given, for apps of its own, chosen by the install's
 * platform. Without credentials a server pushes through central's relay
 * (`./relay.ts`, D145). A platform with
 * no credentials, or Apple without an HTTP/2 `fetch` (Workers), answers
 * `failed` with `platform_not_configured`, so nothing is retried.
 */
import { Apns } from './apns.ts';
import { Fcm } from './fcm.ts';
import { RELAY_HANDLE } from './relay.ts';
import type {
  PushChannel,
  PushCredentials,
  PushFetch,
  PushResult,
  PushTarget,
  SealedPush,
} from './types.ts';

export * from './types.ts';
export { Apns, apnsPayload, APNS_HOSTS } from './apns.ts';
export { Fcm, fcmMessage, FCM_TOKEN_URL } from './fcm.ts';
export { RelayPush, RELAY_HANDLE } from './relay.ts';

/** A handle from central's relay: this channel can't use it, so the install registers again. */
const RELAYED: PushResult = { status: 'invalid_device', code: null, reason: 'relay_handle' };
const NOT_CONFIGURED: PushResult = {
  status: 'failed',
  code: null,
  reason: 'platform_not_configured',
};

export interface DirectPushOptions {
  credentials: PushCredentials;
  /** For Google, and Apple where it speaks HTTP/2. */
  fetch: PushFetch;
  /** A `fetch` that speaks HTTP/2, which Apple requires; without one, Apple is not sent to. */
  http2Fetch?: PushFetch | undefined;
  now?: () => number;
}

export class DirectPush implements PushChannel {
  private readonly apns: Apns | null;
  private readonly fcm: Fcm | null;

  constructor({ credentials, fetch, http2Fetch, now }: DirectPushOptions) {
    this.apns =
      credentials.apns && http2Fetch
        ? new Apns({ ...credentials.apns, fetch: http2Fetch, now })
        : null;
    this.fcm = credentials.fcm ? new Fcm({ ...credentials.fcm, fetch, now }) : null;
  }

  /** Which platforms this server can send to. */
  get platforms(): ('apns' | 'fcm')[] {
    return [...(this.apns ? (['apns'] as const) : []), ...(this.fcm ? (['fcm'] as const) : [])];
  }

  send(target: PushTarget, push: SealedPush): Promise<PushResult> {
    // Registered when central's relay held the token: unusable here; the app registers again when it opens.
    if (target.token.startsWith(RELAY_HANDLE)) return Promise.resolve(RELAYED);
    const channel = target.platform === 'apns' ? this.apns : this.fcm;
    return channel ? channel.send(target, push) : Promise.resolve(NOT_CONFIGURED);
  }
}
