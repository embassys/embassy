/**
 * Connecting a Todoist account with the server's own Todoist app: the
 * authorization code flow on Todoist's OAuth endpoints, on the SDK's
 * `oauth2Auth`. Access tokens last an hour; each refresh returns a new
 * refresh token, which the core stores in place of the old one (reusing an
 * old one after a minute revokes every token the owner gave the app).
 */
import { oauth2Auth, type KindId } from '@embassys/connector-sdk';
import * as z from 'zod';
import { API, todoistError } from './api.ts';
import type { TodoistSettings } from './settings.ts';

/** Reading tasks and projects, and adding and changing tasks (`read_tasks`, `write_task`, `update_task`). */
export const DATA_READ_WRITE = 'data:read_write';

/** What a connection asks for. Todoist names no scope for the account itself. */
export function scopesFor(kinds: readonly KindId[]): string[] {
  return kinds.length === 0 || kinds.includes('task') ? [DATA_READ_WRITE] : [];
}

export const SCOPES = scopesFor(['task']);

const user = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  email: z.string().nullish(),
  full_name: z.string().nullish(),
});

export const todoistAuth = oauth2Auth<TodoistSettings>({
  authorizeUrl: 'https://app.todoist.com/oauth/authorize',
  tokenUrl: 'https://api.todoist.com/oauth/access_token',
  // Todoist's revocation takes the app's own credentials, which `revokeUrl`
  // does not send: Disconnect forgets the token here, and the owner removes
  // the app in Todoist's Integrations settings.
  client: (settings) => ({ id: settings.clientId, secret: settings.clientSecret }),
  scopes: (kinds) => scopesFor(kinds),
  scopeSeparator: ',',
  mapError: todoistError,

  async identify(http) {
    const me = await http.json(`${API}/user`, { schema: user, what: 'user' });
    // Todoist's user ID stays with the account; its address can change.
    return { subject: me.id, label: me.email || me.full_name || me.id };
  },
});
