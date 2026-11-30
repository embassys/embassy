/**
 * What every Microsoft Graph call shares: how Graph's and the token
 * endpoint's errors read, how many calls run at once in one mailbox, and
 * Graph's page links as cursors. The calls themselves go through
 * `RunContext.http`, which keeps the limits of one provider call
 * (`@embassys/connector-sdk`).
 */
import {
  ConnectorError,
  retryAfter,
  type MapError,
  type RunContext,
} from '@embassys/connector-sdk';

export const GRAPH = 'https://graph.microsoft.com/v1.0';

/**
 * Outlook takes at most four requests at once from one app for one mailbox
 * and answers more with 429 (Microsoft Graph throttling limits). The SDK
 * runs up to `PROVIDER_CONCURRENCY` (8) provider calls at once, so each run,
 * which is one account, holds its calls to four.
 */
export const MAILBOX_CONCURRENCY = 4;

interface Gate {
  running: number;
  waiting: (() => void)[];
}
const gates = new WeakMap<object, Gate>();

/** Runs `call` once fewer than four of this run's Graph calls are in flight. */
export async function inMailbox<T>(
  context: RunContext<unknown>,
  call: () => Promise<T>,
): Promise<T> {
  let gate = gates.get(context);
  if (!gate) gates.set(context, (gate = { running: 0, waiting: [] }));
  if (gate.running >= MAILBOX_CONCURRENCY)
    await new Promise<void>((resolve) => gate.waiting.push(resolve));
  gate.running++;
  try {
    return await call();
  } finally {
    gate.running--;
    gate.waiting.shift()?.();
  }
}

/**
 * The page token in Graph's `@odata.nextLink`: its `$skiptoken`, or its
 * `$skip` for the calls that page by count, as a cursor that can only be
 * given back to the same call. Null on the last page.
 */
export function pageToken(nextLink: string | undefined): string | null {
  if (nextLink === undefined) return null;
  let url: URL;
  try {
    url = new URL(nextLink);
  } catch {
    throw new ConnectorError('invalid_response', 'nextLink');
  }
  const token = url.searchParams.get('$skiptoken');
  if (token) return `t:${token}`;
  const skip = url.searchParams.get('$skip');
  if (skip && /^\d+$/.test(skip)) return `s:${skip}`;
  throw new ConnectorError('invalid_response', 'nextLink without a page token');
}

/** A cursor as the query parameter Graph gave it in, refused when it is not one of ours. */
export function pageQuery(cursor: string | undefined): Record<string, string> {
  if (!cursor) return {};
  if (cursor.startsWith('t:') && cursor.length > 2) return { $skiptoken: cursor.slice(2) };
  if (/^s:\d+$/.test(cursor)) return { $skip: cursor.slice(2) };
  throw new ConnectorError('invalid_input', 'cursor_invalid');
}

/**
 * Whether a failed answer says an ID names nothing: Graph answers an ID
 * that is not one of its own 400 `ErrorInvalidIdMalformed`, not 404.
 */
export function malformedId(error: unknown): boolean {
  return (
    error instanceof ConnectorError &&
    /^400\b/.test(error.detail ?? '') &&
    /ErrorInvalidIdMalformed/.test(error.detail ?? '')
  );
}

/** Whether `id` can be a segment of a Graph URL: `encodeURIComponent` leaves `.` and `..`. */
export function segmentId(id: string): boolean {
  return id !== '' && id !== '.' && id !== '..' && !id.includes('/');
}

/**
 * The codes in a failed answer: Graph's `{error: {code, innerError: {code}}}`
 * and the token endpoint's `{error, error_codes: [AADSTS numbers]}`.
 */
function codesIn(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const codes: string[] = [];
  if ('error' in body) {
    const error = body.error;
    if (typeof error === 'string') codes.push(error);
    else if (typeof error === 'object' && error !== null) {
      if ('code' in error && typeof error.code === 'string') codes.push(error.code);
      const inner = 'innerError' in error ? error.innerError : null;
      if (typeof inner === 'object' && inner !== null && 'code' in inner)
        if (typeof inner.code === 'string') codes.push(inner.code);
    }
  }
  if ('error_codes' in body && Array.isArray(body.error_codes))
    for (const code of body.error_codes as unknown[])
      if (typeof code === 'number') codes.push(`AADSTS${code}`);
  return codes;
}

/**
 * The app registration itself is wrong, which only the server's admin can
 * fix: a secret that is wrong (7000215) or expired (7000222), an app that is
 * not found (700016) or not allowed for these accounts (50194, 700054), a
 * redirect address it does not list (50011).
 */
const SETUP_CODES = new Set([
  'invalid_client',
  'unauthorized_client',
  'AADSTS7000215',
  'AADSTS7000222',
  'AADSTS700016',
  'AADSTS50011',
  'AADSTS50194',
  'AADSTS700054',
]);
/** A sign-in that has to be done again: expired, revoked or needing new consent. */
const RECONNECT_CODES = new Set([
  'invalid_grant',
  'InvalidAuthenticationToken',
  'AADSTS70008',
  'AADSTS700082',
  'AADSTS50173',
  'AADSTS65001',
]);
const SCOPE_CODES = new Set(['ErrorAccessDenied', 'Authorization_RequestDenied', 'AccessDenied']);
/** The account has no Exchange Online mailbox Graph can reach. */
const NO_MAILBOX = new Set([
  'MailboxNotEnabledForRESTAPI',
  'ErrorMailboxNotEnabledForRESTAPI',
  'MailboxNotSupportedForRESTAPI',
]);

/** Turns a failed Microsoft answer into a ConnectorError with a reason assistants can act on. */
export const microsoftError: MapError = (response, { text, json }) => {
  const codes = codesIn(json);
  const detail = `${response.status} ${codes.join(',') || text.slice(0, 200)}`;
  // Before invalid_grant: a bad secret is the admin's to fix, not the owner's.
  if (codes.some((c) => SETUP_CODES.has(c)))
    return new ConnectorError('provider_configuration_error', detail);
  if (response.status === 401 || codes.some((c) => RECONNECT_CODES.has(c)))
    return new ConnectorError('reconnect_required', detail);
  // Graph throttles with 429, and sometimes 503, each with Retry-After.
  if (response.status === 429 || (response.status === 503 && response.headers.has('retry-after')))
    return new ConnectorError('rate_limited', detail, { retryAfter: retryAfter(response) });
  if (response.status === 403 && codes.some((c) => SCOPE_CODES.has(c)))
    return new ConnectorError('insufficient_scope', detail);
  if (codes.some((c) => NO_MAILBOX.has(c)))
    return new ConnectorError('refused', {
      code: 'microsoft.mailbox_unavailable',
      message:
        'This Microsoft account has no Outlook mailbox that apps can reach, such as an account without Exchange Online.',
    });
  if (response.status >= 500) return new ConnectorError('temporarily_unavailable', detail);
  return new ConnectorError('upstream_error', detail);
};
