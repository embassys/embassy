/**
 * Thin wrapper around `token-store.ts` for scripts that need the configured
 * Todoist refresh token store from `process.env`.
 */
import { readEnv } from './env.ts';
import { createTodoistTokenStore, type TokenStore } from './token-store.ts';

/** Resolves the configured Todoist token store from environment variables. */
export function todoistTokenStore(
  source: Record<string, string | undefined> = process.env,
): TokenStore | undefined {
  const env = readEnv(source);
  if (env.todoist) {
    return createTodoistTokenStore(env.todoist.tokenStore, {
      log: (line) => console.log(line),
    });
  }
  // Allow todoist-login to write to a configured store even before a seed token exists.
  const tokenFile = source.LIVE_TODOIST_TOKEN_FILE?.trim();
  if (tokenFile) {
    return createTodoistTokenStore(
      { backend: 'file', path: tokenFile },
      { log: (line) => console.log(line) },
    );
  }
  const opItem = source.LIVE_TODOIST_1PASSWORD_ITEM?.trim();
  if (opItem) {
    return createTodoistTokenStore(
      {
        backend: '1password',
        item: opItem,
        vault: source.LIVE_TODOIST_1PASSWORD_VAULT?.trim() || undefined,
        field: source.LIVE_TODOIST_1PASSWORD_FIELD?.trim() || 'refresh_token',
      },
      { log: (line) => console.log(line) },
    );
  }
  const keychain = source.LIVE_TODOIST_KEYCHAIN?.trim();
  if (keychain) {
    return createTodoistTokenStore(
      { backend: 'keychain', service: keychain },
      { log: (line) => console.log(line) },
    );
  }
  if (source.LIVE_TODOIST_REFRESH_TOKEN?.trim()) {
    return createTodoistTokenStore(
      { backend: 'env', token: source.LIVE_TODOIST_REFRESH_TOKEN.trim() },
      { log: (line) => console.log(line) },
    );
  }
  return createTodoistTokenStore(
    { backend: 'env', token: '' },
    { log: (line) => console.log(line) },
  );
}

/** The stored refresh token, or undefined. */
export async function storedToken(
  source: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
  return todoistTokenStore(source)?.read();
}

/** Keeps `token` as the stored refresh token. */
export async function storeToken(
  token: string,
  source: Record<string, string | undefined> = process.env,
): Promise<void> {
  const store = todoistTokenStore(source);
  if (!store) return;
  await store.withLock(() => store.write(token));
}
