/**
 * Outlook mail over Microsoft Graph v1.0 as an `EmailProvider`: `$search`
 * on `/me/messages` finds, `messages/{id}` reads, `attachments/{id}`
 * downloads, `sendMail` sends, and a message's update and `move` change it
 * (D261). The tools are built by `defineEmail` in `@embassys/connector-sdk`.
 */
import {
  addresses,
  ConnectorError,
  flattenMarkup,
  MAX_BODY_CHARS,
  MESSAGE_NOT_FOUND,
  type EmailMessage,
  type EmailProvider,
  type MessageChanges,
  type MessageMove,
  type RunContext,
  type SearchNode,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import { GRAPH, inMailbox, malformedId, pageQuery, pageToken, segmentId } from './api.ts';
import type { MicrosoftSettings } from './settings.ts';

type Context = RunContext<MicrosoftSettings>;

/** The KQL search for a parsed search, Graph's `$search`. Values are always quoted. */
export function kql(node: SearchNode): string {
  // KQL has no escape inside quotes: a quote or backslash in a value becomes a space.
  const quoted = (value: string) => `"${value.replace(/["\\]/g, ' ').trim()}"`;
  switch (node.type) {
    case 'term':
      return node.field ? `${node.field}:${quoted(node.value)}` : quoted(node.value);
    case 'range': {
      const parts: string[] = [];
      if (node.start) parts.push(`received${node.startInclusive ? '>=' : '>'}${node.start}`);
      if (node.end) parts.push(`received${node.endInclusive ? '<=' : '<'}${node.end}`);
      return parts.length > 1 ? `(${parts.join(' AND ')})` : (parts[0] ?? '');
    }
    case 'not':
      return `NOT (${kql(node.child)})`;
    case 'and':
      return `(${node.children.map(kql).join(' AND ')})`;
    case 'or':
      return `(${node.children.map(kql).join(' OR ')})`;
  }
}

const recipient = z.object({
  emailAddress: z.object({ address: z.string().nullish() }).nullish(),
});
const graphMessage = z.object({
  id: z.string(),
  subject: z.string().nullish(),
  from: recipient.nullish(),
  toRecipients: z.array(recipient).nullish(),
  ccRecipients: z.array(recipient).nullish(),
  receivedDateTime: z.string().nullish(),
  bodyPreview: z.string().nullish(),
  body: z.object({ contentType: z.string().optional(), content: z.string().nullish() }).nullish(),
  hasAttachments: z.boolean().nullish(),
  parentFolderId: z.string().nullish(),
});
type GraphMessage = z.infer<typeof graphMessage>;
const messagesPage = z.object({
  value: z.array(graphMessage).default([]),
  '@odata.nextLink': z.string().optional(),
});
const graphAttachment = z.object({
  id: z.string(),
  name: z.string().nullish(),
  contentType: z.string().nullish(),
  size: z.number().int().nonnegative().nullish(),
  '@odata.type': z.string().optional(),
});
type GraphAttachment = z.infer<typeof graphAttachment>;

const HEADER_FIELDS =
  'id,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,hasAttachments,parentFolderId';
const FULL_FIELDS = `${HEADER_FIELDS},body`;
/** Graph turns the body into plain text itself; HTML that slips through is flattened. */
const TEXT_BODY = { prefer: 'outlook.body-content-type="text"' };

function address(value: z.infer<typeof recipient> | null | undefined): string | null {
  return addresses(value?.emailAddress?.address ?? undefined)[0] ?? null;
}

function bodyText(body: GraphMessage['body']): string {
  const content = body?.content?.trim() ?? '';
  return body?.contentType?.toLowerCase() === 'html' ? flattenMarkup(content) : content;
}

export function toEmailMessage(
  item: GraphMessage,
  withBody: boolean,
  attachments: GraphAttachment[],
): EmailMessage {
  const received = item.receivedDateTime ? new Date(item.receivedDateTime) : null;
  return {
    id: item.id,
    from: address(item.from),
    subject: item.subject ?? null,
    received_at: received && !Number.isNaN(received.getTime()) ? received.toISOString() : null,
    to: (item.toRecipients ?? []).flatMap((r) => address(r) ?? []),
    cc: (item.ccRecipients ?? []).flatMap((r) => address(r) ?? []),
    snippet: item.bodyPreview ?? null,
    body_text: withBody ? bodyText(item.body).slice(0, MAX_BODY_CHARS) : null,
    // HTML is flattened into body_text, never passed on.
    body_html: null,
    attachments: attachments.map((a) => ({
      filename: a.name ?? 'attachment',
      media_type: a.contentType ?? 'application/octet-stream',
      size_bytes: a.size ?? 0,
    })),
  };
}

/**
 * The Deleted Items and Junk Email folders, whose messages a search leaves
 * out as Gmail's leaves out its trash and spam (Envoy's `_outlook_excluded`).
 * Asked once per run.
 */
const excludedFolders = new WeakMap<Context, Promise<Set<string>>>();
function excluded(context: Context): Promise<Set<string>> {
  let found = excludedFolders.get(context);
  if (!found) {
    found = Promise.all(
      ['deleteditems', 'junkemail'].map(async (name) => {
        const folder = await inMailbox(context, () =>
          context.http.json(`${GRAPH}/me/mailFolders/${name}`, {
            query: { $select: 'id' },
            schema: z.object({ id: z.string().min(1) }),
            gone: 'null',
            what: 'mailFolders.get',
          }),
        );
        return folder?.id ?? null;
      }),
    ).then((ids) => new Set(ids.filter((id) => id !== null)));
    excludedFolders.set(context, found);
  }
  return found;
}

/**
 * The headers each search listed, so reading a listed message without its
 * body asks Graph nothing more: Outlook takes few requests at once.
 */
const listed = new WeakMap<Context, Map<string, GraphMessage>>();

/** A message's file attachments, in the order Graph lists them; items and links are left out. */
async function attachmentsOf(context: Context, id: string): Promise<GraphAttachment[]> {
  const page = await inMailbox(context, () =>
    context.http.json(`${GRAPH}/me/messages/${encodeURIComponent(id)}/attachments`, {
      query: { $select: 'id,name,contentType,size' },
      schema: z.object({ value: z.array(graphAttachment).default([]) }),
      what: 'attachments.list',
    }),
  );
  return page.value.filter(
    (a) =>
      (a['@odata.type'] ?? '#microsoft.graph.fileAttachment') === '#microsoft.graph.fileAttachment',
  );
}

/** One message, with its body and attachments or with headers only; null when it is gone, deleted or junk. */
async function message(
  context: Context,
  id: string,
  full: boolean,
): Promise<{ record: EmailMessage; files: GraphAttachment[] } | null> {
  if (!segmentId(id)) return null;
  const cached = full ? undefined : listed.get(context)?.get(id);
  const item =
    cached ??
    (await inMailbox(context, () =>
      context.http.json(`${GRAPH}/me/messages/${encodeURIComponent(id)}`, {
        query: { $select: full ? FULL_FIELDS : HEADER_FIELDS },
        headers: full ? TEXT_BODY : {},
        schema: graphMessage,
        gone: 'null',
        what: 'messages.get',
      }),
    ).catch((error: unknown) => {
      // An ID that is not Graph's names no message, as one that is gone.
      if (malformedId(error)) return null;
      throw error;
    }));
  if (item === null || item.id !== id) return null;
  if (item.parentFolderId && (await excluded(context)).has(item.parentFolderId)) return null;
  const files = full && item.hasAttachments ? await attachmentsOf(context, id) : [];
  return { record: toEmailMessage(item, full, files), files };
}

/** One attachment's bytes; the SDK checks they are the size Graph listed. */
async function attachmentContent(
  context: Context,
  messageId: string,
  attachmentId: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const body = await inMailbox(context, () =>
    context.http.json(
      `${GRAPH}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
      {
        // As Gmail's: 10 MiB of file in base64, with room for the rest of the answer.
        maxBytes: 14 * 1024 * 1024,
        schema: z.object({ contentBytes: z.string() }),
        what: 'attachments.get',
      },
    ),
  );
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body.contentBytes))
    throw new ConnectorError('invalid_response', 'the attachment is not base64');
  const binary = atob(body.contentBytes);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Where a change moves a message: Graph's well-known folders. */
const FOLDERS: Record<MessageMove, string> = {
  archive: 'archive',
  trash: 'deleteditems',
  inbox: 'inbox',
};

/**
 * A change to some messages (D261): each message looked up first, so one
 * the account has not got is refused before anything changes; then read and
 * categories (Outlook's labels) in one update each, then the move, which
 * gives the message a new ID.
 */
async function changeMessages(
  context: Context,
  ids: string[],
  changes: MessageChanges,
): Promise<{ ids: string[] }> {
  if (!ids.every(segmentId)) throw new ConnectorError('refused', { code: MESSAGE_NOT_FOUND });
  const found = await Promise.all(
    ids.map((id) =>
      inMailbox(context, () =>
        context.http.json(`${GRAPH}/me/messages/${encodeURIComponent(id)}`, {
          query: { $select: 'id,categories' },
          schema: z.object({ id: z.string(), categories: z.array(z.string()).nullish() }),
          gone: 'null',
          what: 'messages.get',
        }),
      ).catch((error: unknown) => {
        if (malformedId(error)) return null;
        throw error;
      }),
    ),
  );
  if (found.some((message, i) => message === null || message.id !== ids[i]))
    throw new ConnectorError('refused', { code: MESSAGE_NOT_FOUND });

  const taken = new Set(changes.removeLabels.map((name) => name.toLowerCase()));
  return {
    ids: await Promise.all(
      ids.map(async (id, i) => {
        const before = found[i]!.categories ?? [];
        const kept = before.filter((name) => !taken.has(name.toLowerCase()));
        const known = new Set(kept.map((name) => name.toLowerCase()));
        const categories = [
          ...kept,
          ...changes.addLabels.filter((name) => !known.has(name.toLowerCase())),
        ];
        const relabelled =
          categories.length !== before.length || categories.some((name, n) => name !== before[n]);
        if (relabelled || changes.read !== null)
          await inMailbox(context, () =>
            context.http.json(`${GRAPH}/me/messages/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              json: {
                ...(relabelled && { categories }),
                ...(changes.read !== null && { isRead: changes.read }),
              },
              what: 'messages.update',
            }),
          );
        if (!changes.move) return id;
        const moved = await inMailbox(context, () =>
          context.http.json(`${GRAPH}/me/messages/${encodeURIComponent(id)}/move`, {
            method: 'POST',
            json: { destinationId: FOLDERS[changes.move!] },
            schema: z.object({ id: z.string() }),
            what: 'messages.move',
          }),
        );
        return moved.id;
      }),
    ),
  };
}

/** Outlook mail as an email provider: the SDK builds `read_email`, `send_email` and `update_email` from it. */
export const outlookMail: EmailProvider<MicrosoftSettings> = {
  // Graph's attachment `size` is the attachment item's, with its name and
  // other properties: always more than the file's bytes (303 for a 29-byte
  // text file, checked on a real account).
  attachmentSizes: 'at_most',
  change: changeMessages,

  async search(context, { search, pageSize, cursor }) {
    const page = await inMailbox(context, () =>
      context.http.json(`${GRAPH}/me/messages`, {
        query: {
          // The whole KQL as one quoted value, its quotes escaped.
          $search: `"${kql(search).replace(/"/g, '\\"')}"`,
          $top: pageSize,
          $select: HEADER_FIELDS,
          ...pageQuery(cursor),
        },
        schema: messagesPage,
        what: 'messages.search',
      }),
    );
    let seen = listed.get(context);
    if (!seen) listed.set(context, (seen = new Map()));
    for (const item of page.value) seen.set(item.id, item);
    return {
      ids: page.value.map((item) => item.id),
      next: pageToken(page['@odata.nextLink']),
    };
  },

  async get(context, id, { body }) {
    return (await message(context, id, body))?.record ?? null;
  },

  // A download reads the message in full, then one of its attachments by
  // Graph's own attachment ID from that same read.
  async attachment(context, id, index) {
    const found = await message(context, id, true);
    if (!found) return null;
    const part = found.files[index];
    return {
      message: found.record,
      content: part ? () => attachmentContent(context, id, part.id) : null,
    };
  },

  async send(context, { to, subject, body }) {
    // sendMail names no message, and a draft needs Mail.ReadWrite, which is
    // not asked for: the message carries an ID of ours in a header instead,
    // which the receipt gives and the Sent Items copy keeps.
    const id = crypto.randomUUID();
    await inMailbox(context, () =>
      context.http.json(`${GRAPH}/me/sendMail`, {
        method: 'POST',
        json: {
          message: {
            subject,
            body: { contentType: 'Text', content: body },
            toRecipients: [{ emailAddress: { address: to } }],
            internetMessageHeaders: [{ name: 'X-Embassy-Message-Id', value: id }],
          },
          saveToSentItems: true,
        },
        what: 'sendMail',
      }),
    );
    return { id };
  },
};
