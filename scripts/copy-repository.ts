/**
 * The GitHub repository a deploy button's copy is built from, as
 * `owner/name`, for the admin page's Update now button (D179): an adapter's
 * Vite build bakes it into the bundle, and the server links to the copy's
 * Update Embassy workflow. The host's own variable comes first, when it sets
 * one, else the clone's `origin`. Only the two names are kept, never a
 * credential in the address; null outside a GitHub clone.
 */
import { execFileSync } from 'node:child_process';
import { githubRepository } from '../apps/server/src/update-link.ts';

export function copyRepository(fromHost?: string): string | null {
  return githubRepository(fromHost) ?? githubRepository(origin());
}

function origin(): string | null {
  try {
    return execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}
