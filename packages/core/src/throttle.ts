/**
 * An optional limiter a deployment may plug in (`shouldThrottle`), asked at
 * fixed points: at the edge before any token is checked, on the paths that
 * sign someone in, for each MCP tool call and event method, before each test
 * POST to an assistant's webhook, for each `/v1` call, for each call another
 * server sends, before each call is held open for an answer, for each read
 * or write under a permission, before each request email and before each
 * sign-in email. Without one, the server's default limiter counts some of
 * them in the database (D136). The server never knows what is behind it.
 */

/** A call the limiter is asked about. */
export type LimitedCall =
  /**
   * Any request to `/mcp` or `/v1`, before its token or session is checked;
   * `credential` is a hash of the token. No client address: limits per
   * address are the proxy's or the WAF's (D134).
   */
  | { kind: 'edge'; credential: string | null }
  /**
   * A request to a path that signs someone in or starts a sign-in (Better
   * Auth's `/api/auth/*`, `/auth/*`, the sign-in page, the phone app's
   * return), before anything else answers it; `credential` is a hash of the
   * bearer token, phone session or session cookie it presents (D86).
   */
  | { kind: 'auth'; credential: string | null }
  /** An MCP tool call, before it runs. */
  | { kind: 'mcp.tool'; tool: string; userId: Id<'user'>; clientId: string; target: string | null }
  /** An MCP event method. */
  | {
      kind: 'mcp.events';
      method: 'events/list' | 'events/subscribe' | 'events/unsubscribe';
      userId: Id<'user'>;
      clientId: string;
    }
  /**
   * A call another server signed (`POST /federation/v1/tools/{tool}`), once
   * its signature is checked and before anything is written for it (D131):
   * `server` is the asking server's name, `handle` the person asking there,
   * `target` the username asked here.
   */
  | { kind: 'federation'; server: string; handle: string; tool: string; target: string }
  /**
   * A call about to be held open for an answer (D135): a request just asked
   * or a write held for someone to confirm, a phone's answer, or the
   * holder's own decision on the page their client opened. `server` is the
   * asker's server when they are on another one, null for someone here. A
   * refusal answers `waiting` at once, as the call would after its wait.
   */
  | { kind: 'wait'; userId: Id<'user'>; clientId: string; server: string | null }
  /**
   * A test POST to an assistant's webhook, about to be sent to check a
   * callback it subscribed (`events/subscribe`), failed or not; a callback
   * verified in the last five minutes is reused without one. A refusal
   * answers the subscribe `rate_limited`, and nothing is sent.
   */
  | { kind: 'webhook'; userId: Id<'user'>; clientId: string }
  /** A `/v1` call once its session is known; `route` is the route's pattern, such as `/v1/grants/:id`. */
  | { kind: 'v1'; method: string; route: string; userId: Id<'user'> | null }
  /**
   * A run under a permission, with how many records it is about to read (1
   * for anything else) and the owner's accounts it runs on.
   */
  | {
      kind: 'grant';
      grantId: string;
      ownerId: Id<'user'>;
      holderId: Id<'user'>;
      capability: string;
      records: number;
      connectionIds: string[];
    }
  /**
   * A request email about to go to `userId`, who may have no sign-in of their
   * own yet (`signedIn` false), about the person asking (`aboutId`), with
   * the asker's server when they are on another one (`server`, D131; null
   * for someone here). A refusal leaves it unsent; the request still waits in
   * the app.
   */
  | {
      kind: 'email';
      userId: Id<'user'>;
      signedIn: boolean;
      aboutId: string | null;
      server: string | null;
    }
  /**
   * A sign-in email about to go to an address (D191): a code to sign in, to
   * confirm a new account's address or to choose a new password, or the note
   * that the address already has an account. `address` is a keyed hash of
   * the address, never the address; there may be no account for it yet. A
   * refusal leaves it unsent, and the page answers the same.
   */
  | { kind: 'sign-in-email'; address: string };

/** Null lets the call through; a number refuses it, to be tried again after that many seconds. */
export type ShouldThrottle = (call: LimitedCall) => number | null | Promise<number | null>;

/**
 * The seconds to wait before trying `call` again, or null to let it through.
 * A limiter that fails lets the call through, so its outage never takes the
 * server down; each failure is logged as `throttle check failed`.
 */
export async function throttled(
  shouldThrottle: ShouldThrottle | undefined,
  call: LimitedCall,
): Promise<number | null> {
  if (!shouldThrottle) return null;
  try {
    const seconds = await shouldThrottle(call);
    return seconds === null ? null : Math.max(1, Math.ceil(seconds));
  } catch (error) {
    console.error(
      'throttle check failed',
      call.kind,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
import type { Id } from '@embassys/storage';
