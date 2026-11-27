/**
 * Services paused by an operator while the server runs (D77): a row in the
 * database pauses one, from
 * the next request on every instance within `PAUSED_REFRESH_MS`, and deleting
 * it resumes it, with no deploy and no admin page. A paused service is off
 * exactly as one the admin or the deployment turned off (D43): every read,
 * action and new connection through it is refused with
 * `integration_disabled:<slug>`, and permissions and connections are kept.
 * A well-shaped slug the server does not have pauses nothing.
 *
 * The list is one value in the settings store (`services-paused`), changed
 * with compare-and-swap so two operators never lose each other's change.
 */
import type { SettingsStore } from '@embassys/storage';
import { messageOf, type Log } from './log.ts';

const PAUSED_KEY = 'services-paused';
/** How often each instance reads the list again. */
export const PAUSED_REFRESH_MS = 15_000;
/** The client API's service slugs, such as `google_gmail` and `google_calendar`. */
const SLUG = /^[a-z][a-z0-9_]{0,63}$/;

export interface PausedService {
  /** Why, for the operators; never shown to the people using the server. */
  reason: string | null;
  /** When it was paused, ISO 8601. */
  at: string;
}

export type PausedServices = Record<string, PausedService>;

function parse(raw: string | null): PausedServices {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' ? (value as PausedServices) : {};
  } catch {
    return {};
  }
}

/** The services paused now, by slug. */
export async function pausedServices(settings: SettingsStore): Promise<PausedServices> {
  return parse(await settings.get(PAUSED_KEY));
}

async function change(
  settings: SettingsStore,
  edit: (paused: PausedServices) => PausedServices | null,
): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const raw = await settings.get(PAUSED_KEY);
    const next = edit(parse(raw));
    if (!next) return false;
    const value = JSON.stringify(next);
    if (
      raw === null
        ? await settings.create(PAUSED_KEY, value)
        : await settings.swap(PAUSED_KEY, raw, value)
    )
      return true;
  }
  throw new Error('The paused services kept changing; try again.');
}

/** Pauses a service; false when it was paused already. */
export async function pauseService(
  settings: SettingsStore,
  slug: string,
  reason: string | null = null,
  now: Date = new Date(),
): Promise<boolean> {
  if (!SLUG.test(slug)) throw new Error(`${JSON.stringify(slug)} is not a service slug.`);
  return change(settings, (paused) =>
    paused[slug] ? null : { ...paused, [slug]: { reason, at: now.toISOString() } },
  );
}

/** Resumes a paused service; false when it was not paused. */
export async function resumeService(settings: SettingsStore, slug: string): Promise<boolean> {
  return change(settings, (paused) => {
    if (!paused[slug]) return null;
    const { [slug]: _resumed, ...rest } = paused;
    return rest;
  });
}

/**
 * The set of services that are off, kept current: the ones the settings turn
 * off, plus the paused ones, read again at most every `PAUSED_REFRESH_MS`.
 * `refresh` runs before each request; a failed read keeps the last list.
 */
export function liveOff(settings: SettingsStore, configured: readonly string[], log: Log) {
  const off = new Set(configured);
  let readAt = -Infinity;
  let reading: Promise<void> | null = null;
  return {
    off,
    async refresh(): Promise<void> {
      if (performance.now() - readAt < PAUSED_REFRESH_MS) return;
      reading ??= (async () => {
        try {
          const paused = await pausedServices(settings);
          off.clear();
          for (const slug of configured) off.add(slug);
          for (const slug of Object.keys(paused)) off.add(slug);
          readAt = performance.now();
        } catch (error) {
          log.error('paused_services.read_failed', { message: messageOf(error) });
        } finally {
          reading = null;
        }
      })();
      await reading;
    },
  };
}
