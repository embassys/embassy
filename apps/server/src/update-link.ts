/**
 * Where the admin page's Update now button goes (D179): the page that starts
 * this deployment's update, and what to do there. A server cannot change its
 * own code, so the button only opens the page; the admin starts the update
 * there, and the server holds no key that could change its code.
 */

/** The page that starts the update, and the one sentence the admin page shows beside the button. */
export interface UpdateLink {
  /** An https address. */
  url: string;
  steps: string;
}

/** Embassy's own repository, which has no update to run. */
const UPSTREAM = 'embassys/embassy';

/**
 * `owner/name` of a GitHub repository from its address in any of git's forms
 * (`https://github.com/owner/name(.git)`, with or without credentials, or
 * `git@github.com:owner/name.git`), or from `owner/name` itself; null for
 * anything else. Only the two names are kept, never a credential.
 */
export function githubRepository(address: string | null | undefined): string | null {
  const text = address?.trim();
  if (!text) return null;
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      text,
    );
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * The Update Embassy workflow of a copy a deploy button made
 * (`.github/workflows/update.yml`, D147): pressing Run workflow there updates
 * the copy and the host deploys it. Null for no repository and for Embassy's
 * own.
 */
export function copyUpdate(repository: string | null | undefined): UpdateLink | null {
  const name = githubRepository(repository);
  if (!name || name.toLowerCase() === UPSTREAM) return null;
  return {
    url: `https://github.com/${name}/actions/workflows/update.yml`,
    steps:
      'On GitHub, press Run workflow, then the green Run workflow. Your host deploys the update in a few minutes.',
  };
}
