/**
 * The Microsoft test account (Outlook.com): fresh tokens from its stored
 * refresh token, and the events and messages the run writes there to read
 * back through the server. Its refresh token covers what the server asked
 * Microsoft for before `update_email` (D261), so the runner can seed events
 * and send itself mail, but not delete mail (no `Mail.ReadWrite`, which only
 * `update_email` needs): the messages it sends stay in the test inbox, each
 * subject starting with `Embassy live`.
 */
import * as z from 'zod';

export const GRAPH = 'https://graph.microsoft.com/v1.0';
const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
/** Marks events this runner wrote, so a later run can remove leftovers. */
export const MARKER = 'Embassy live';

export interface MicrosoftClient {
  clientId: string;
  clientSecret: string;
}

export interface MicrosoftTokens {
  accessToken: string;
  scopes: string[];
}

const tokenResponse = z.object({ access_token: z.string(), scope: z.string().default('') });

export async function refreshMicrosoft(
  client: MicrosoftClient,
  refreshToken: string,
): Promise<MicrosoftTokens> {
  const response = await fetch(TOKEN_URL, {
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
  if (!response.ok)
    throw new Error(
      `Microsoft refused the stored refresh token (${response.status}): ${text.slice(0, 200)}. ` +
        'Get a new one with `pnpm --filter @embassys/live microsoft-login`.',
    );
  const body = tokenResponse.parse(JSON.parse(text));
  return { accessToken: body.access_token, scopes: body.scope.split(' ').filter(Boolean) };
}

async function graph(
  token: string,
  path: string,
  init: { method?: string; body?: string } = {},
): Promise<Response> {
  const response = await fetch(`${GRAPH}${path}`, {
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

export async function deleteEvent(token: string, id: string): Promise<void> {
  await graph(token, `/me/events/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Removes the events earlier runs left in the next 60 days. */
export async function removeLeftoverEvents(token: string): Promise<number> {
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const response = await graph(
    token,
    `/me/calendar/calendarView?startDateTime=${from}&endDateTime=${to}&$select=id,subject&$top=200`,
  );
  const page = z
    .object({ value: z.array(z.object({ id: z.string(), subject: z.string().nullish() })) })
    .parse(await response.json());
  const leftovers = page.value.filter((e) => e.subject?.startsWith(MARKER));
  for (const event of leftovers) await deleteEvent(token, event.id);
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
