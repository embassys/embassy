/**
 * An email provider as an interface (D153): a connector for another mail
 * service implements `EmailProvider` and `defineEmail` builds `read_email`,
 * `send_email` and `update_email` (D261) from it. The SDK keeps what every provider must do the
 * same way: the search's own check of each message (`released`), bodies for
 * the first messages of a page only, a page token that repeats, reading a
 * kept result again by ID, opening one message and downloading one of its
 * attachments at the size it was listed.
 */
import type * as z from 'zod';
import { defineCapability, type Capability, type RunContext } from '../connector.ts';
import {
  BODIES_PER_PAGE,
  emailSearchContract,
  emailSendContract,
  emailUpdateContract,
  MAX_BODY_CHARS,
  messageChanges,
  released,
  type MessageChanges,
  type searchInput,
  type searchOutput,
  type sendInput,
  type sendOutput,
  type updateInput,
  type updateOutput,
} from '../contracts/email.ts';
import { ConnectorError } from '../errors.ts';
import type { EmailMessage } from '../kinds.ts';
import { parseSearch, type SearchNode } from '../search.ts';
import { bounded } from '../util.ts';
import { searchWithin } from '../windows.ts';
import { PROVIDER_CONCURRENCY, repeated } from './shared.ts';

export interface EmailProvider<Settings> {
  /**
   * One page of the messages `search` finds, newest first: their IDs and the
   * provider's token for the next page. Turn the parsed search into the
   * provider's own query; finding more than it asks is safe, as each message
   * is checked against it again.
   */
  search: (
    context: RunContext<Settings>,
    query: { search: SearchNode; pageSize: number; cursor: string | undefined },
  ) => Promise<{ ids: string[]; next: string | null }>;
  /**
   * One message by ID, with its text as plain text when `body` (HTML
   * flattened with `flattenMarkup`), else its headers and snippet only: a body
   * not asked for must never be fetched. Null when it is gone.
   */
  get: (
    context: RunContext<Settings>,
    id: string,
    options: { body: boolean },
  ) => Promise<EmailMessage | null>;
  /**
   * One read of a message in full and its attachment at `index`, in the
   * order `get` lists them: `content` fetches the bytes, null when it has
   * none there. Null when the message is gone. Left out, attachments are not
   * offered for download.
   */
  attachment?: (
    context: RunContext<Settings>,
    id: string,
    index: number,
  ) => Promise<{
    message: EmailMessage;
    content: (() => Promise<Uint8Array<ArrayBuffer>>) | null;
  } | null>;
  /**
   * What an attachment's listed `size_bytes` is: `exact` (the default), the
   * file's bytes, which a download must match; or `at_most`, a size the file
   * never exceeds, such as Outlook's, which counts the attachment's own
   * properties too, so a download may be smaller but never larger.
   */
  attachmentSizes?: 'exact' | 'at_most';
  /** Sends one plain-text message; returns the sent message's ID. Left out, no `send_email`. */
  send?: (
    context: RunContext<Settings>,
    message: { to: string; subject: string; body: string },
  ) => Promise<{ id: string }>;
  /**
   * Changes messages by ID (D261): moves them (archive, trash or back to the
   * inbox), puts labels on and takes them off by name, and marks them read
   * or unread. Returns each message's ID after the change, in order.
   * Refuses a message the account has not got with `MESSAGE_NOT_FOUND`,
   * before changing anything. Left out, no `update_email`.
   */
  change?: (
    context: RunContext<Settings>,
    ids: string[],
    changes: MessageChanges,
  ) => Promise<{ ids: string[] }>;
  /**
   * Whether `update_email` is served with these settings, such as a
   * deployment that asks for the scope it needs; left out, whenever
   * `change` is given.
   */
  offersChanges?: (settings: Settings) => boolean;
}

/** A message as the contract releases it: the body cut, or none when not asked for, and never HTML. */
function shaped(message: EmailMessage, body: boolean): EmailMessage {
  return {
    ...message,
    body_text:
      body && message.body_text !== null ? message.body_text.slice(0, MAX_BODY_CHARS) : null,
    body_html: null,
  };
}

/** A message read in full that the search still releases, refused otherwise. */
function stillReleased(search: SearchNode, message: EmailMessage | null): EmailMessage {
  if (!message) throw new ConnectorError('invalid_response', 'the message is no longer there');
  if (!released(search, message))
    throw new ConnectorError('invalid_response', 'the message no longer matches the search');
  return message;
}

/** `read_email`, and `send_email` when the provider sends, for one mail service. */
export function defineEmail<Settings>(
  provider: EmailProvider<Settings>,
): Capability<Settings, z.ZodObject, z.ZodObject>[] {
  const read = async (context: RunContext<Settings>, id: string, body: boolean) => {
    const message = await provider.get(context, id, { body });
    return message && shaped(message, body);
  };
  const { attachment, send, change } = provider;
  const atMost = provider.attachmentSizes === 'at_most';

  const search = defineCapability<Settings, typeof searchInput, typeof searchOutput>({
    ...emailSearchContract,

    async run(context, input) {
      // Kept to the owner's window by when each message came (D249): asked
      // of the provider and checked on every message it returns.
      const search = searchWithin(parseSearch(input.query_search), context.window);
      const page = await provider.search(context, {
        search,
        pageSize: input.page_size,
        cursor: input.cursor,
      });
      repeated(page.next, input.cursor);
      const messages = await bounded(page.ids, PROVIDER_CONCURRENCY, (id, i) =>
        read(context, id, i < BODIES_PER_PAGE),
      );
      return {
        messages: messages.filter((m) => m !== null && released(search, m)) as EmailMessage[],
        next_cursor: page.next,
      };
    },

    // Kept (D37): the same messages again by ID, with bodies for the same
    // ones, and one message in full for get_record_details.
    keep: {
      async recall(context, input, kept) {
        const search = parseSearch(String(input.query_search));
        const messages = await bounded(kept.ids, PROVIDER_CONCURRENCY, (id) =>
          read(context, id, kept.full.includes(id)),
        );
        return {
          messages: messages.filter((m) => m !== null && released(search, m)),
          next_cursor: null,
        };
      },
      full: (message) => message.body_text !== null,
      details: {
        // A message listed without its body may also list its attachments only once opened.
        fields: ['body_text', 'attachments'],
        async open(context, input, id) {
          return stillReleased(
            parseSearch(String(input.query_search)),
            await read(context, id, true),
          );
        },
      },
      ...(attachment && {
        files: {
          async read(context, input, id, index) {
            const found = await attachment(context, id, index);
            const record = stillReleased(
              parseSearch(String(input.query_search)),
              found && shaped(found.message, true),
            );
            const listed = record.attachments[index];
            if (!found?.content || !listed) return { record, file: null };
            const { content } = found;
            const size = listed.size_bytes ?? 0;
            return {
              record,
              file: {
                filename: listed.filename ?? 'attachment',
                mimeType: listed.media_type ?? 'application/octet-stream',
                size,
                async content() {
                  const bytes = await content();
                  if (atMost ? bytes.length > size : bytes.length !== size)
                    throw new ConnectorError(
                      'invalid_response',
                      atMost
                        ? 'the attachment is larger than its message listed'
                        : 'the attachment is not the size its message listed',
                    );
                  return bytes;
                },
              },
            };
          },
        },
      }),
    },
  });
  const changes = change
    ? [
        defineCapability<Settings, typeof updateInput, typeof updateOutput>({
          ...emailUpdateContract,
          ...(provider.offersChanges && { offered: provider.offersChanges }),
          async run(context, input) {
            const ids = [...new Set(input.message_ids)];
            const changed = await change(context, ids, messageChanges(input));
            if (changed.ids.length !== ids.length)
              throw new ConnectorError(
                'invalid_response',
                'the provider did not change each message',
              );
            return { status: 'updated' as const, message_ids: changed.ids };
          },
          // The messages as they are now, headers only, for the owner's
          // preview of a request (D261): one the account has not got is left out.
          async targets(context, input) {
            const ids = [...new Set(input.message_ids)];
            const found = await bounded(ids, PROVIDER_CONCURRENCY, (id) =>
              read(context, id, false),
            );
            return found.filter((m) => m !== null);
          },
        }),
      ]
    : [];
  if (!send) return [search, ...changes];

  return [
    search,
    defineCapability<Settings, typeof sendInput, typeof sendOutput>({
      ...emailSendContract,
      async run(context, input) {
        const sent = await send(context, input);
        return { message_id: sent.id, status: 'sent' as const };
      },
    }),
    ...changes,
  ];
}
