/**
 * Pushing through Embassys central's relay (D145), the default: only central
 * holds the Apple and Google keys, so no server needs them. A phone's token
 * goes to the relay once, when the app registers; this server keeps the
 * opaque handle the relay answers (the token sealed by central, which keeps
 * no copy), never the token itself, and sends each push
 * already sealed for that device (RFC 8291), so the relay sees who gets a push
 * and when, never what it says.
 */
import { CentralError, type Federation } from '@embassys/central';
import type { PushChannel, PushResult, PushTarget, SealedPush } from './types.ts';

/** What the relay answers for a token: its handles all start so. */
export const RELAY_HANDLE = 'rly_';
/** A token registered while this server pushed straight to Apple and Google (D143): the app registers again. */
const DIRECT: PushResult = { status: 'invalid_device', code: null, reason: 'direct_token' };

export class RelayPush implements PushChannel {
  readonly platforms = ['apns', 'fcm'] as const;
  private readonly federation: Federation;

  constructor(federation: Federation) {
    this.federation = federation;
  }

  /** The handle to keep for this install: the relay keeps its token. */
  async register(target: PushTarget): Promise<{ token: string } | { refused: string }> {
    try {
      const { handle } = await this.federation.central.registerDevice(target);
      return { token: handle };
    } catch (failure) {
      if (failure instanceof CentralError) return { refused: failure.reason };
      throw failure;
    }
  }

  /** Tells the relay an install is gone here; a failure only leaves it there unused. */
  async forget(token: string): Promise<void> {
    if (token.startsWith(RELAY_HANDLE))
      await this.federation.central.forgetDevice(token).catch(() => {});
  }

  async send(target: PushTarget, push: SealedPush): Promise<PushResult> {
    if (!target.token.startsWith(RELAY_HANDLE)) return DIRECT;
    try {
      return await this.federation.central.sendPush(target.token, {
        ...push,
        sealed: new Uint8Array(push.sealed),
      });
    } catch (failure) {
      // Central refused or couldn't be reached: worth another try, as an unreachable provider is.
      return {
        status: 'retry',
        code: failure instanceof CentralError ? failure.status : null,
        reason: failure instanceof CentralError ? failure.reason : 'relay_unreachable',
      };
    }
  }
}
