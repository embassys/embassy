/**
 * Push channels: through central's relay (D145, the default) or straight to
 * Apple and Google with a deployment's own credentials (D143): what a channel
 * is given and what it answers, as Envoy's `envoy_push.provider` has them.
 */

export type PushPlatform = 'apns' | 'fcm';

/** The phone install a push goes to: the provider's own token for it. */
export interface PushTarget {
  platform: PushPlatform;
  /** The app's bundle ID (APNs topic) or Android application ID. */
  appId: string;
  environment: 'production' | 'development';
  token: string;
}

/** A push already sealed for one device (RFC 8291). */
export interface SealedPush {
  id: string;
  action: 'show' | 'clear';
  /** Ciphertext for this device only; Apple and Google never see the plaintext. */
  sealed: Uint8Array;
  collapseId: string;
  /** `background` is a silent wake-up (a location or device-calendar ask). */
  level: 'time-sensitive' | 'active' | 'passive' | 'background';
  /** Shown only if the device cannot open the sealed text. */
  fallback: string;
  expiresAt: Date;
}

export interface PushResult {
  /** `invalid_device`: the provider will never take this token again, so the install is removed. */
  status: 'delivered' | 'retry' | 'invalid_device' | 'failed';
  code: number | null;
  reason: string | null;
}

/** Sends one sealed push to one install. */
export interface PushChannel {
  /** The platforms it can send to: those with credentials (and, for Apple, HTTP/2). */
  readonly platforms: readonly PushPlatform[];
  /**
   * What to keep for an install the app registers: central's relay keeps the
   * token and answers a handle (D145). Left out, the token itself is kept.
   */
  register?(target: PushTarget): Promise<{ token: string } | { refused: string }>;
  /** Tells the channel an install is gone here. */
  forget?(token: string): Promise<void>;
  send(target: PushTarget, push: SealedPush): Promise<PushResult>;
}

/** The provider credentials a server sends with (D143): Embassys' or a deployment's own apps'. */
export interface PushCredentials {
  /** Apple: the team, the key's ID and the `.p8` key itself (PKCS #8 PEM). */
  apns?: { teamId: string; keyId: string; privateKey: string } | undefined;
  /** Google: a Firebase service account's project, address and private key (PKCS #8 PEM). */
  fcm?: { projectId: string; clientEmail: string; privateKey: string } | undefined;
}

/** A `fetch`: the platform's own, or one that speaks HTTP/2 for Apple. */
export type PushFetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;
