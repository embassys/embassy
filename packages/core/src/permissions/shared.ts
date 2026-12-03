/**
 * What the pieces of the permission layer share and nobody else needs: the
 * clock they read and wait on, and a few constants.
 */
import { sleep, sleepingDecisions, type Decisions, type MayHold } from '../decisions.ts';
import type { PermissionsOptions } from './types.ts';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Why the assistant says it makes a call, as kept: one trimmed line of at most 300 characters. */
export function purposeOf(request: { purpose?: string | undefined }): string | undefined {
  return request.purpose?.trim().slice(0, 300) || undefined;
}

/** The time, and waiting on it, injectable so tests answer during a wait. */
export interface Clock {
  now(): Date;
  /** How long a call waits for an answer. */
  waitMs: number;
  /** Wakes a held wait (D135): the deployment's, else a sleep of the backoff. */
  decisions: Decisions;
  /** Whether a call may be held open now (the limiter's `wait`). */
  mayHold: MayHold;
}

export function clockOf(
  options: Pick<PermissionsOptions, 'now' | 'sleep' | 'waitMs' | 'decisions' | 'mayHold'>,
): Clock {
  const now = () => (options.now ?? (() => new Date()))();
  return {
    now,
    waitMs: options.waitMs ?? 60_000,
    decisions:
      options.decisions ?? sleepingDecisions(options.sleep ?? sleep, () => now().getTime()),
    mayHold: options.mayHold ?? (async () => true),
  };
}

export async function sha256(content: Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', content));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
