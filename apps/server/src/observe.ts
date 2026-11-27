/**
 * What a deployment may watch (D78): `scale.observe` in `createEmbassy` hears of the
 * events that tell whether a server is healthy, to count them, alert on them
 * or send them to its own logs and metrics. Each event names a kind of thing
 * that happened and never a person, an address, a token or a body. Without
 * an observer nothing changes; an observer that throws is ignored.
 */
import type { LimitedCall, ShouldThrottle } from '@embassys/core';

export type ObservedEvent =
  /** The deployment's limiter refused a call (D61). */
  | { kind: 'throttled'; call: LimitedCall['kind']; seconds: number }
  /** The limiter threw, so the call went through. */
  | { kind: 'throttle_failed'; call: LimitedCall['kind'] }
  /** A request ended in an unexpected error (500), by its route's pattern. */
  | { kind: 'request_failed'; method: string; route: string }
  /** A run of the scheduled job: how long it took and when something is next due. */
  | {
      kind: 'jobs';
      ms: number;
      nextDueAt: Date | null;
      failed: boolean;
      /** Access-log rows and audit events still waiting in the outbox after the run (D245). */
      auditWaiting?: number;
    }
  /**
   * An access-log row or audit event the storage did not take (D245):
   * `deferred` when the outbox kept it for the job, else it was lost.
   */
  | { kind: 'audit_not_recorded'; deferred: boolean }
  /** A send that will not be tried again: a push to a phone or an MCP event to an assistant. */
  | { kind: 'gave_up'; what: 'push' | 'mcp_event' };

export type Observe = (event: ObservedEvent) => void;

/** The observer, made safe to call anywhere: what it throws is dropped. */
export function safeObserve(observe: Observe | undefined): Observe {
  if (!observe) return () => {};
  return (event) => {
    try {
      observe(event);
    } catch {
      // A broken observer must never break what it watches.
    }
  };
}

/** The limiter, telling the observer what it refused and when it failed. */
export function observedThrottle(
  shouldThrottle: ShouldThrottle | undefined,
  observe: Observe,
): ShouldThrottle | undefined {
  if (!shouldThrottle) return undefined;
  return async (call) => {
    let seconds: number | null;
    try {
      seconds = await shouldThrottle(call);
    } catch (error) {
      observe({ kind: 'throttle_failed', call: call.kind });
      throw error;
    }
    if (seconds !== null) observe({ kind: 'throttled', call: call.kind, seconds });
    return seconds;
  };
}
