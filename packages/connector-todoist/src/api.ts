/**
 * What every Todoist call shares: the API's address, how its errors read,
 * and the owner's projects by name. The calls themselves go through
 * `RunContext.http`, which keeps the limits of one provider call
 * (`@embassys/connector-sdk`).
 */
import {
  ConnectorError,
  retryAfter,
  type MapError,
  type RunContext,
} from '@embassys/connector-sdk';
import * as z from 'zod';

export const API = 'https://api.todoist.com/api/v1';
/** Where the owner opens a task. */
export const APP = 'https://app.todoist.com/app';

/** The codes in a failed answer: the OAuth endpoints' `error` and the API's `error_tag`. */
function codesIn(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const codes: string[] = [];
  for (const key of ['error', 'error_tag'] as const)
    if (key in body && typeof (body as Record<string, unknown>)[key] === 'string')
      codes.push((body as Record<string, string>)[key]!);
  return codes;
}

/** The app itself is wrong, which only the server's admin can fix. */
const SETUP_CODES = new Set(['invalid_client', 'unauthorized_client', 'redirect_uri_mismatch']);

/** Turns a failed Todoist answer into a ConnectorError with a reason assistants can act on. */
export const todoistError: MapError = (response, { text, json }) => {
  const codes = codesIn(json);
  const detail = `${response.status} ${codes.join(',') || text.slice(0, 200)}`;
  // Before invalid_grant: a bad secret is the admin's to fix, not the owner's.
  if (codes.some((c) => SETUP_CODES.has(c)))
    return new ConnectorError('provider_configuration_error', detail);
  if (response.status === 401 || codes.includes('invalid_grant'))
    return new ConnectorError('reconnect_required', detail);
  if (response.status === 429)
    return new ConnectorError('rate_limited', detail, { retryAfter: retryAfter(response) });
  if (response.status === 403) return new ConnectorError('insufficient_scope', detail);
  if (response.status >= 500) return new ConnectorError('temporarily_unavailable', detail);
  return new ConnectorError('upstream_error', detail);
};

/** Whether `id` can be a segment of a Todoist URL. */
export function segmentId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

const project = z.object({ id: z.string(), name: z.string() });
const projectsPage = z.object({
  results: z.array(project).default([]),
  next_cursor: z.string().nullish(),
});
/** At most this many pages of projects (200 each) are read for one run. */
const MAX_PROJECT_PAGES = 10;

const projectsOf = new WeakMap<object, Promise<Map<string, string>>>();

/** The owner's projects, ID → name, read once per run. */
export function projects(context: RunContext<unknown>): Promise<Map<string, string>> {
  let found = projectsOf.get(context);
  if (!found) {
    found = (async () => {
      const names = new Map<string, string>();
      let cursor: string | undefined;
      for (let i = 0; i < MAX_PROJECT_PAGES; i++) {
        const page = await context.http.json(`${API}/projects`, {
          query: { limit: 200, cursor },
          schema: projectsPage,
          what: 'projects',
        });
        for (const p of page.results) names.set(p.id, p.name);
        if (!page.next_cursor) break;
        cursor = page.next_cursor;
      }
      return names;
    })();
    projectsOf.set(context, found);
    found.catch(() => projectsOf.delete(context));
  }
  return found;
}

/** The ID of the project named `name` (any case), or a refusal naming it. */
export async function projectId(context: RunContext<unknown>, name: string): Promise<string> {
  const asked = name.trim().toLowerCase();
  for (const [id, own] of await projects(context))
    if (own.trim().toLowerCase() === asked) return id;
  throw new ConnectorError('refused', {
    code: 'todoist.project_not_found',
    message: `The owner has no Todoist project named ${name.trim()}.`,
  });
}
