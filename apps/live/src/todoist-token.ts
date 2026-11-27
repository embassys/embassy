/**
 * Where the Todoist test account's refresh token lives between live checks.
 * Todoist sends a new refresh token on every refresh and revokes every token
 * when an old one is used again a minute later, so each check must keep the
 * newest. With `LIVE_TODOIST_KEYCHAIN` (a macOS Keychain service name) the
 * scripts read and replace it there themselves, never printing it; without
 * it, `LIVE_TODOIST_REFRESH_TOKEN` is read and the new token is printed.
 */
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';

const service = process.env.LIVE_TODOIST_KEYCHAIN;

/** The stored refresh token, or undefined. */
export function storedToken(): string | undefined {
  if (!service) return process.env.LIVE_TODOIST_REFRESH_TOKEN || undefined;
  try {
    return execFileSync(
      'security',
      ['find-generic-password', '-a', userInfo().username, '-s', service, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    return undefined;
  }
}

/** Keeps `token` as the stored refresh token. */
export function storeToken(token: string): void {
  if (!service) {
    console.log('\nStore this as LIVE_TODOIST_REFRESH_TOKEN; the one before it stops working:\n');
    console.log(token);
    return;
  }
  execFileSync(
    'security',
    ['add-generic-password', '-U', '-a', userInfo().username, '-s', service, '-w', token],
    { stdio: 'ignore' },
  );
  console.log(`Kept the new refresh token in the Keychain (${service}).`);
}
