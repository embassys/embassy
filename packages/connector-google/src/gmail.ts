/**
 * Email over Gmail API v1: `users.messages.list` finds, `users.messages.get`
 * reads, `attachments.get` downloads, `messages.send` sends, and
 * `messages.batchModify`, `messages.trash` and `messages.untrash` with
 * `labels.list` and `labels.create` change messages (D261).
 */
import {
  addresses,
  bounded,
  ConnectorError,
  MAX_BODY_CHARS,
  MESSAGE_NOT_FOUND,
  flattenMarkup,
  PROVIDER_CONCURRENCY,
  type EmailMessage,
  type EmailProvider,
  type MessageChanges,
  type RunContext,
  type SearchNode,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import type { GoogleSettings } from './settings.ts';

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export {
  addresses,
  BODIES_PER_PAGE,
  MAX_BODY_CHARS,
  released,
  searchInput,
  searchOutput,
  sendInput,
  sendOutput,
} from '@embassys/connector-sdk';
const HEADERS = ['From', 'To', 'Cc', 'Subject', 'Date'];

function epoch(day: string, end: boolean): number {
  const moment = Date.parse(`${day}T00:00:00Z`) / 1000;
  return end ? moment + 24 * 60 * 60 : moment;
}

/** The Gmail search for a parsed search. Values are always quoted operands. */
export function gmailQuery(node: SearchNode): string {
  switch (node.type) {
    case 'term': {
      const value = `"${node.value}"`;
      return node.field ? `${node.field}:${value}` : value;
    }
    case 'range': {
      const parts: string[] = [];
      // Gmail's after: and before: take epoch seconds and are exclusive.
      if (node.start) parts.push(`after:${epoch(node.start, !node.startInclusive) - 1}`);
      if (node.end) parts.push(`before:${epoch(node.end, node.endInclusive)}`);
      return parts.length > 1 ? `(${parts.join(' ')})` : (parts[0] ?? '');
    }
    case 'not':
      return `-(${gmailQuery(node.child)})`;
    case 'and':
      return `(${node.children.map(gmailQuery).join(' ')})`;
    case 'or':
      return `(${node.children.map(gmailQuery).join(' OR ')})`;
  }
}

const header = z.object({ name: z.string(), value: z.string() });
interface Part {
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: z.infer<typeof header>[] | undefined;
  body?: {
    size?: number | undefined;
    data?: string | undefined;
    attachmentId?: string | undefined;
  };
  parts?: Part[] | undefined;
}
const part: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(header).optional(),
    body: z
      .object({
        size: z.number().optional(),
        data: z.string().optional(),
        attachmentId: z.string().optional(),
      })
      .optional(),
    parts: z.array(part).optional(),
  }),
);
const gmailMessage = z.object({
  id: z.string(),
  threadId: z.string().optional(),
  snippet: z.string().optional(),
  internalDate: z.string().optional(),
  payload: part.optional(),
});
const listPage = z.object({
  messages: z.array(z.object({ id: z.string() })).default([]),
  nextPageToken: z.string().optional(),
});

function decode(data: string | undefined): string {
  if (!data) return '';
  try {
    const binary = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

/** The best text of a message, preferring text/plain; HTML is flattened, never passed on. */
function bodyText(payload: Part): string {
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (p: Part) => {
    if (p.mimeType === 'text/plain' && p.body?.data && !p.filename) plain.push(decode(p.body.data));
    else if (p.mimeType === 'text/html' && p.body?.data && !p.filename)
      html.push(decode(p.body.data));
    for (const child of p.parts ?? []) walk(child);
  };
  walk(payload);
  return plain.join('\n').trim() || flattenMarkup(html.join('\n'));
}

/** An attachment as Gmail lists it, with the ID to download it. */
interface GmailAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

/** Attachments in the order Gmail lists them, with the IDs to download each. */
export function attachmentsOf(payload: Part | undefined): GmailAttachment[] {
  const out: GmailAttachment[] = [];
  const walk = (p: Part) => {
    if (p.filename && p.body?.attachmentId)
      out.push({
        id: p.body.attachmentId,
        filename: p.filename,
        mimeType: p.mimeType ?? 'application/octet-stream',
        size: p.body.size ?? 0,
      });
    for (const child of p.parts ?? []) walk(child);
  };
  if (payload) walk(payload);
  return out;
}

/** The name in a From header such as `"Ann Lee" <ann@example.com>`, or null. */
export function displayName(value: string | undefined): string | null {
  const match = /^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/.exec(value ?? '');
  return match?.[1] ? match[1] : null;
}

export function toEmailMessage(
  item: z.infer<typeof gmailMessage>,
  withBody: boolean,
): EmailMessage {
  const headers = new Map(
    (item.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value] as const),
  );
  const millis = item.internalDate ? Number(item.internalDate) : Number.NaN;
  const text = withBody && item.payload ? bodyText(item.payload) : null;
  return {
    id: item.id,
    from: addresses(headers.get('from'))[0] ?? null,
    subject: headers.get('subject') ?? null,
    received_at: Number.isFinite(millis) ? new Date(millis).toISOString() : null,
    to: addresses(headers.get('to')),
    cc: addresses(headers.get('cc')),
    snippet: item.snippet ?? null,
    body_text: text === null ? null : text.slice(0, MAX_BODY_CHARS),
    // HTML is flattened into body_text, never passed on.
    body_html: null,
    attachments: attachmentsOf(item.payload).map(({ filename, mimeType, size }) => ({
      filename,
      media_type: mimeType,
      size_bytes: size,
    })),
  };
}

/** One message, with its body or with headers only. */
export async function getMessage(
  context: RunContext<GoogleSettings>,
  id: string,
  withBody: boolean,
): Promise<z.infer<typeof gmailMessage>> {
  const url = new URL(`${GMAIL_API}/messages/${encodeURIComponent(id)}`);
  if (withBody) url.searchParams.set('format', 'full');
  else {
    // Headers and a snippet only: the body never leaves Google.
    url.searchParams.set('format', 'metadata');
    for (const name of HEADERS) url.searchParams.append('metadataHeaders', name);
  }
  return context.http.json(url, { schema: gmailMessage, what: 'messages.get' });
}

/**
 * Gmail as an email provider: the SDK builds `read_email`, `send_email` and,
 * where the settings turn Gmail's changes on, `update_email` from it.
 */
export const gmail: EmailProvider<GoogleSettings> = {
  // Changes need `gmail.modify`, asked for only while they are on (D261).
  offersChanges: (settings) => settings.gmailChanges === true,
  change: changeMessages,

  async search(context, { search, pageSize, cursor }) {
    const url = new URL(`${GMAIL_API}/messages`);
    url.searchParams.set('q', gmailQuery(search));
    url.searchParams.set('maxResults', String(pageSize));
    if (cursor) url.searchParams.set('pageToken', cursor);
    const page = await context.http.json(url, { schema: listPage, what: 'messages.list' });
    return { ids: page.messages.map((m) => m.id), next: page.nextPageToken ?? null };
  },

  // Null when Gmail has no such message, as the provider's `get` says.
  async get(context, id, { body }) {
    try {
      return toEmailMessage(await getMessage(context, id, body), body);
    } catch (error) {
      if (missingMessage(error)) return null;
      throw error;
    }
  },

  // A download reads the message in full, then one of its attachments by
  // Gmail's own attachment ID from that same read.
  async attachment(context, id, index) {
    const raw = await getMessage(context, id, true);
    const part = attachmentsOf(raw.payload)[index];
    return {
      message: toEmailMessage(raw, true),
      content: part ? () => attachmentContent(context, id, part.id) : null,
    };
  },

  async send(context, { to, subject, body }) {
    const raw = base64(plainMessage(to, subject, body))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const sent = await context.http.json(`${GMAIL_API}/messages/send`, {
      method: 'POST',
      json: { raw },
      schema: z.object({ id: z.string() }),
      what: 'messages.send',
    });
    return { id: sent.id };
  },
};

/**
 * Whether a failed answer says the message is not there: gone (404, 410),
 * or an ID Gmail refuses as not one of its own (400 `invalidArgument`).
 */
function missingMessage(error: unknown): boolean {
  return (
    error instanceof ConnectorError &&
    /^(404|410)\b|^400 .*invalidArgument/.test(error.detail ?? '')
  );
}

/**
 * System labels a change may put on or take off by name: starring and
 * marking important. The inbox, the trash and unread have changes of their
 * own, and the rest (sent, drafts, spam, chats) are Gmail's to set.
 */
const SYSTEM_LABELS = new Set(['STARRED', 'IMPORTANT']);

const labelList = z.object({
  labels: z
    .array(z.object({ id: z.string(), name: z.string(), type: z.string().optional() }))
    .default([]),
});

/**
 * The IDs of labels by name, compared without case: the owner's own and
 * the system labels a change may set. With `make`, an own label that is not
 * there yet is made; without it, one that is not there is left out.
 */
async function labelIds(
  context: RunContext<GoogleSettings>,
  names: string[],
  make: boolean,
): Promise<string[]> {
  if (!names.length) return [];
  const { labels } = await context.http.json(`${GMAIL_API}/labels`, {
    schema: labelList,
    what: 'labels.list',
  });
  const byName = new Map(labels.map((label) => [label.name.toLowerCase(), label]));
  const ids: string[] = [];
  for (const name of names) {
    const found = byName.get(name.toLowerCase());
    if (found?.type === 'system' && !SYSTEM_LABELS.has(found.id))
      throw new ConnectorError('refused', {
        code: 'google.label_reserved',
        message: `Gmail sets the ${found.name} label itself; use archive, trash, inbox or read instead.`,
      });
    if (found) ids.push(found.id);
    else if (make) {
      const made = await context.http.json(`${GMAIL_API}/labels`, {
        method: 'POST',
        json: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
        schema: z.object({ id: z.string() }),
        what: 'labels.create',
      });
      ids.push(made.id);
    }
  }
  return ids;
}

/**
 * A change to some messages (D261): each message looked up first, so one
 * the account has not got is refused before anything changes; then labels
 * and read, one `batchModify` for all; then the trash, or out of it.
 */
async function changeMessages(
  context: RunContext<GoogleSettings>,
  ids: string[],
  changes: MessageChanges,
): Promise<{ ids: string[] }> {
  // An ID that cannot be a segment of the address names no message of the account.
  if (ids.some((id) => id === '.' || id === '..' || id.includes('/')))
    throw new ConnectorError('refused', { code: MESSAGE_NOT_FOUND });
  const found = await bounded(ids, PROVIDER_CONCURRENCY, async (id) => {
    const url = new URL(`${GMAIL_API}/messages/${encodeURIComponent(id)}`);
    url.searchParams.set('format', 'minimal');
    url.searchParams.set('fields', 'id,labelIds');
    return context.http
      .json(url, {
        schema: z.object({ id: z.string(), labelIds: z.array(z.string()).default([]) }),
        gone: 'null',
        what: 'messages.get',
      })
      .catch((error: unknown) => {
        if (missingMessage(error)) return null;
        throw error;
      });
  });
  if (found.some((message, i) => message === null || message.id !== ids[i]))
    throw new ConnectorError('refused', { code: MESSAGE_NOT_FOUND });

  const add = await labelIds(context, changes.addLabels, true);
  const remove = await labelIds(context, changes.removeLabels, false);
  if (changes.move === 'archive') remove.push('INBOX');
  if (changes.move === 'inbox') add.push('INBOX');
  if (changes.read === true) remove.push('UNREAD');
  if (changes.read === false) add.push('UNREAD');

  // Out of the trash first, so the inbox label lands on a message that stays.
  if (changes.move === 'inbox')
    await bounded(
      ids.filter((_, i) => found[i]!.labelIds.includes('TRASH')),
      PROVIDER_CONCURRENCY,
      (id) => postMessage(context, id, 'untrash'),
    );
  if (add.length || remove.length)
    await context.http.json(`${GMAIL_API}/messages/batchModify`, {
      method: 'POST',
      json: { ids, addLabelIds: add, removeLabelIds: remove },
      what: 'messages.batchModify',
    });
  // To the trash last, where Gmail deletes it for good after 30 days.
  if (changes.move === 'trash')
    await bounded(ids, PROVIDER_CONCURRENCY, (id) => postMessage(context, id, 'trash'));
  return { ids };
}

/** `messages.trash` or `messages.untrash` for one message. */
async function postMessage(
  context: RunContext<GoogleSettings>,
  id: string,
  action: 'trash' | 'untrash',
): Promise<void> {
  await context.http.json(`${GMAIL_API}/messages/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
    what: `messages.${action}`,
  });
}

/** One attachment's bytes; the SDK checks they are the size Gmail listed. */
async function attachmentContent(
  context: RunContext<GoogleSettings>,
  messageId: string,
  attachmentId: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const url = new URL(
    `${GMAIL_API}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
  );
  // An attachment's answer may be 14 MiB: 10 MiB of file in base64.
  const body = await context.http.json(url, {
    maxBytes: 14 * 1024 * 1024,
    schema: z.object({ data: z.string() }),
    what: 'attachments.get',
  });
  const content = fromBase64url(body.data);
  if (!content) throw new ConnectorError('invalid_response', 'the attachment is not base64url');
  return content;
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value)) return null;
  const binary = atob(value.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** One header value with no line breaks, so nothing can add a header; RFC 2047 when not ASCII. */
function headerValue(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${base64(value)}?=`;
}

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A plain-text message as RFC 5322, its body base64 in 76-character lines. */
export function plainMessage(to: string, subject: string, body: string): string {
  const encoded = base64(body.replace(/\r?\n/g, '\r\n')).replace(/.{76}(?=.)/g, '$&\r\n');
  return [
    `To: ${to}`,
    `Subject: ${headerValue(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encoded,
  ].join('\r\n');
}
