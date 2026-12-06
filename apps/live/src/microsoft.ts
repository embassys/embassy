/**
 * The Microsoft test account (M365 / Entra test tenant, or personal Outlook.com):
 * fresh tokens from its stored refresh token, and the events and messages the
 * run writes there to read back through the server.
 *
 * Set `LIVE_MICROSOFT_TENANT` to an M365 / Entra tenant ID or domain to avoid
 * consumer Outlook.com abuse locks (`AADSTS70000`).
 */
import * as z from 'zod';

export const GRAPH = 'https://graph.microsoft.com/v1.0';
export const LOGIN_BASE = 'https://login.microsoftonline.com';
/** Marks events this runner wrote, so a later run can remove leftovers. */
export const MARKER = 'Embassy live';

export interface MicrosoftClient {
  clientId: string;
  clientSecret: string;
  /** Entra tenant (`common`, `organizations`, `consumers`, directory GUID, or domain). */
  tenant?: string | undefined;
}

export interface MicrosoftTokens {
  accessToken: string;
  refreshToken?: string | undefined;
  scopes: string[];
}

const tokenResponse = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  scope: z.string().default(''),
});

/** Authority base URL for OAuth2 authorize/token endpoints. */
export function microsoftLoginBase(tenant?: string): string {
  return `${LOGIN_BASE}/${encodeURIComponent(tenant?.trim() || 'common')}/oauth2/v2.0`;
}

/** True when `tenant` targets an organizational M365 / Entra tenant rather than consumer Outlook.com. */
export function isOrganizationalTenant(tenant?: string): boolean {
  const normalized = (tenant ?? '').trim().toLowerCase();
  return Boolean(normalized && normalized !== 'common' && normalized !== 'consumers');
}

export async function refreshMicrosoft(
  client: MicrosoftClient,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MicrosoftTokens> {
  const response = await fetchImpl(`${microsoftLoginBase(client.tenant)}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      scope: 'https://graph.microsoft.com/.default offline_access',
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    const abuseHint = text.includes('AADSTS70000')
      ? ' Consumer Outlook.com accounts trigger AADSTS70000 abuse locks; prefer an M365 / Entra test tenant (set LIVE_MICROSOFT_TENANT).'
      : '';
    throw new Error(
      `Microsoft refused the stored refresh token (${response.status}): ${text.slice(0, 200)}.${abuseHint} ` +
        'Get a new one with `pnpm --filter @embassys/live microsoft-login`.',
    );
  }
  const body = tokenResponse.parse(JSON.parse(text));
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    scopes: body.scope.split(' ').filter(Boolean),
  };
}

async function graph(
  token: string,
  path: string,
  init: { method?: string; body?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const response = await fetchImpl(`${GRAPH}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      prefer: 'outlook.timezone="UTC"',
    },
  });
  if (!response.ok && response.status !== 404)
    throw new Error(
      `Graph ${init.method ?? 'GET'} ${path}: ${response.status} ${await response.text()}`,
    );
  return response;
}

/** Adds an event to the default calendar; returns its ID. */
export async function addEvent(
  token: string,
  title: string,
  start: Date,
  minutes: number,
): Promise<string> {
  const at = (date: Date) => ({ dateTime: date.toISOString().slice(0, 19), timeZone: 'UTC' });
  const response = await graph(token, '/me/calendar/events', {
    method: 'POST',
    body: JSON.stringify({
      subject: title,
      start: at(start),
      end: at(new Date(start.getTime() + minutes * 60_000)),
    }),
  });
  return z.object({ id: z.string() }).parse(await response.json()).id;
}

export async function getEvent(token: string, id: string): Promise<{ subject: string } | null> {
  const response = await graph(token, `/me/events/${encodeURIComponent(id)}?$select=subject`);
  if (response.status === 404) return null;
  return z.object({ subject: z.string() }).parse(await response.json());
}

export async function deleteEvent(
  token: string,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await graph(token, `/me/events/${encodeURIComponent(id)}`, { method: 'DELETE' }, fetchImpl);
}

export interface RemoveOutlookOptions {
  runId?: string | undefined;
  excludeRunId?: string | undefined;
  olderThanMs?: number | undefined;
  nowMs?: number | undefined;
  dryRun?: boolean | undefined;
  fetch?: typeof fetch | undefined;
}

/** Removes events earlier runs left in the next 60 days (optionally filtered by age or runId). */
export async function removeLeftoverEvents(
  token: string,
  options: RemoveOutlookOptions = {},
): Promise<number> {
  const http = options.fetch ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const from = new Date(nowMs - 86_400_000).toISOString();
  const to = new Date(nowMs + 60 * 86_400_000).toISOString();
  const response = await graph(
    token,
    `/me/calendar/calendarView?startDateTime=${from}&endDateTime=${to}&$select=id,subject,createdDateTime&$top=200`,
    {},
    http,
  );
  const page = z
    .object({
      value: z.array(
        z.object({
          id: z.string(),
          subject: z.string().nullish(),
          createdDateTime: z.string().nullish(),
        }),
      ),
    })
    .parse(await response.json());
  const leftovers = page.value.filter((event) => {
    if (!event.subject?.startsWith(MARKER)) return false;
    if (options.runId && !event.subject.includes(options.runId)) return false;
    if (options.excludeRunId && event.subject.includes(options.excludeRunId)) return false;
    if (options.olderThanMs !== undefined && event.createdDateTime) {
      const created = Date.parse(event.createdDateTime);
      if (Number.isFinite(created) && nowMs - created < options.olderThanMs) return false;
    }
    return true;
  });
  if (!options.dryRun) {
    for (const event of leftovers) await deleteEvent(token, event.id, http);
  }
  return leftovers.length;
}

/** Sends the account a message with one small text attachment. */
export async function sendToSelf(
  token: string,
  address: string,
  subject: string,
  attachment: { name: string; text: string },
): Promise<void> {
  await graph(token, '/me/sendMail', {
    method: 'POST',
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: 'Text', content: `${subject}: a message the live run sent itself.` },
        toRecipients: [{ emailAddress: { address } }],
        attachments: [
          {
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: attachment.name,
            contentType: 'text/plain',
            contentBytes: Buffer.from(attachment.text).toString('base64'),
          },
        ],
      },
      saveToSentItems: true,
    }),
  });
}

/** How many messages in the Inbox have exactly this subject. */
export async function inboxCount(token: string, subject: string): Promise<number> {
  const filter = encodeURIComponent(`subject eq '${subject.replace(/'/g, "''")}'`);
  const response = await graph(
    token,
    `/me/mailFolders/inbox/messages?$filter=${filter}&$select=id&$top=10`,
  );
  return z.object({ value: z.array(z.unknown()) }).parse(await response.json()).value.length;
}

/**
 * The subject of a message an earlier run sent itself with an attachment,
 * still in the Inbox, so a run sends a new one only when there is none:
 * Outlook.com locks a new account that sends itself mail too often
 * ("service abuse mode", AADSTS70000).
 */
export async function earlierAttachmentSubject(token: string): Promise<string | null> {
  const filter = encodeURIComponent(
    `startswith(subject,'${MARKER} attachment') and hasAttachments eq true`,
  );
  const response = await graph(
    token,
    `/me/mailFolders/inbox/messages?$filter=${filter}&$select=subject&$top=1`,
  );
  const page = z
    .object({ value: z.array(z.object({ subject: z.string() })) })
    .parse(await response.json());
  return page.value[0]?.subject ?? null;
}
