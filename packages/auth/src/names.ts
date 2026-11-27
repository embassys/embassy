/**
 * Usernames the server gives new accounts, and the domain of stand-ins'
 * addresses. Apart from `./users.ts` so Better Auth's own hooks, which run
 * before an `Auth` exists, can use them too.
 */

/**
 * The domain of stand-ins' addresses: `.invalid` never receives mail and no
 * Google account has it, so a stand-in can never be signed in to or emailed.
 */
export const STAND_IN_DOMAIN = 'remote.invalid';

/**
 * A username made from the email address's local part that `taken` says
 * nobody has and nobody is held for: the part itself, else with 2, 3… added.
 */
export async function usernameFor(
  email: string,
  taken: (candidate: string) => Promise<boolean>,
): Promise<string> {
  let base = email
    .split('@')[0]!
    .toLowerCase()
    .replace(/[.-]+/g, '_')
    .replace(/[^a-z0-9_]+/g, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, 26);
  if (base.length < 3) base = `user${base}`;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}${n}`;
    if (!(await taken(candidate))) return candidate;
  }
}
