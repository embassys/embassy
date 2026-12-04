/**
 * An email provider as an interface (D153): a connector for another mail
 * service implements `EmailProvider` and `defineEmail` builds `read_email`
 * and `send_email` from it. The SDK keeps what every provider must do the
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
  MAX_BODY_CHARS,
  released,
  type searchInput,
  type searchOutput,
  type sendInput,
  type sendOutput,
} from '../contracts/email.ts';
import { ConnectorError } from '../errors.ts';
import type { EmailMessage } from '../kinds.ts';
import { parseSearch, type SearchNode } from '../search.ts';
import { bounded } from '../util.ts';
import { searchWithin } from '../windows.ts';
import { PROVIDER_CONCURRENCY, repeated } from './shared.ts';

/** One attachment passed to `EmailProvider.send` once its staged upload is loaded (D259). */
export interface EmailSendAttachment {
  filename: string;
  mediaType: string;
  content: Uint8Array<ArrayBuffer>;
}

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
  /** Sends one plain-text message (with optional attachments); returns the sent message's ID. Left out, no `send_email`. */
  send?: (
    context: RunContext<Settings>,
    message: {
      to: string;
      subject: string;
      body: string;
      attachments?: readonly EmailSendAttachment[];
    },
  ) => Promise<{ id: string }>;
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
  const { attachment, send } = provider;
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
  if (!send) return [search];

  return [
    search,
    defineCapability<Settings, typeof sendInput, typeof sendOutput>({
      ...emailSendContract,
      async run(context, input) {
        if (input.attachments?.length)
          throw new ConnectorError('invalid_input', 'attachments must be uploaded before sending');
        const uploads = context.uploads ?? [];
        if ((input.attachment_ids?.length ?? 0) !== uploads.length)
          throw new ConnectorError('invalid_input', 'uploaded attachments could not be resolved');
        const attachments: EmailSendAttachment[] = await Promise.all(
          uploads.map(async (u) => ({
            filename: u.filename,
            mediaType: u.mediaType,
            content: await u.content(),
          })),
        );
        const sent = await send(context, {
          to: input.to,
          subject: input.subject,
          body: input.body,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        return {
          message_id: sent.id,
          status: 'sent' as const,
          ...(uploads.length > 0
            ? {
                attachments: uploads.map((u) => ({
                  filename: u.filename,
                  media_type: u.mediaType,
                  size_bytes: u.sizeBytes,
                })),
              }
            : {}),
        };
      },
    }),
  ];
}
