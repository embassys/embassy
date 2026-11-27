/**
 * A documents provider as an interface (D153): a connector for another
 * documents service implements `DocsProvider` and `defineDocs` builds
 * `read_doc` and `write_doc` from it. The SDK keeps what every provider must
 * do the same way: opening only a document the approved search finds, a page
 * token that repeats, reading a kept result again by ID, and the write's
 * receipt and preview.
 */
import type * as z from 'zod';
import { defineCapability, type Capability, type RunContext } from '../connector.ts';
import {
  ACTIONS,
  docsSearchContract,
  docsWriteContract,
  docsWritePreview,
  DOCUMENT_STEP,
  type DocsAction,
  type docsSearchInput,
  type docsSearchOutput,
  type docsWriteInput,
  type docsWriteOutput,
} from '../contracts/docs.ts';
import { ConnectorError } from '../errors.ts';
import type { DocumentRecord } from '../kinds.ts';
import { bounded } from '../util.ts';
import { earlierDay, inWindow, laterDay } from '../windows.ts';
import { PROVIDER_CONCURRENCY, repeated } from './shared.ts';

/** Opening a document checks it is among the first this many the search finds. */
export const MAX_FOUND = 500;
/** How many documents a page of that check reads. */
const FOUND_PAGE = 100;

/** What a search asks: words, and the days a document was last changed between, each end included. */
export interface DocsQuery {
  query: string;
  /** YYYY-MM-DD: changed on or after it. */
  modifiedFrom?: string | undefined;
  /** YYYY-MM-DD: changed on or before it. */
  modifiedTo?: string | undefined;
}

/**
 * A search's days: the ones it names, kept to the owner's window (D249).
 * Null when nothing can be inside both.
 */
function searched(
  context: RunContext<unknown>,
  input: {
    query_search: string;
    modified_from?: string | undefined;
    modified_to?: string | undefined;
  },
): DocsQuery | null {
  const from = laterDay(input.modified_from, context.window?.from);
  const to = earlierDay(input.modified_to, context.window?.to);
  if (from && to && from > to) return null;
  return {
    query: input.query_search,
    ...(from ? { modifiedFrom: from } : {}),
    ...(to ? { modifiedTo: to } : {}),
  };
}

/** Whether a document was last changed inside a search's days; one with no such day is not. */
function changedIn(document: DocumentRecord, query: DocsQuery): boolean {
  return inWindow(document.modified_at, {
    from: query.modifiedFrom ?? null,
    to: query.modifiedTo ?? null,
  });
}

export interface DocsProvider<Settings> {
  /**
   * One page of the documents whose title or text matches `query`, most
   * recently changed first, without their text (`body_text` null), and the
   * provider's token for the next page.
   */
  search: (
    context: RunContext<Settings>,
    query: DocsQuery & { pageSize: number; cursor: string | undefined },
  ) => Promise<{ documents: DocumentRecord[]; next: string | null }>;
  /**
   * One document by ID, with its text as Markdown (cut with `cutText`) when
   * `text`. Null when it is gone, trashed or not a document.
   */
  get: (
    context: RunContext<Settings>,
    id: string,
    options: { text: boolean },
  ) => Promise<DocumentRecord | null>;
  /** Where the owner opens a document, shown with a write before they confirm it. */
  link: (id: string) => string;
  /** Creates a document from a title and Markdown; returns its ID. */
  create?: (
    context: RunContext<Settings>,
    document: { title: string; content: string },
  ) => Promise<{ id: string }>;
  /** Adds text at the end of a document. */
  append?: (context: RunContext<Settings>, id: string, text: string) => Promise<void>;
  /** Replaces every occurrence of `find`. */
  replace?: (
    context: RunContext<Settings>,
    id: string,
    change: { find: string; replaceWith: string; matchCase: boolean },
  ) => Promise<void>;
  /** Comments on a document, quoting the passage it is about when there is one; returns the comment's ID. */
  comment?: (
    context: RunContext<Settings>,
    id: string,
    comment: { text: string; quote?: string | undefined },
  ) => Promise<{ id: string }>;
}

/**
 * `read_doc`, and `write_doc` when the provider writes, for one documents
 * service. An action the provider leaves out is refused as invalid input.
 */
export function defineDocs<Settings>(
  provider: DocsProvider<Settings>,
): Capability<Settings, z.ZodObject, z.ZodObject>[] {
  /** Whether the search finds the document, among its first `MAX_FOUND` results. */
  const found = async (context: RunContext<Settings>, query: DocsQuery, id: string) => {
    let cursor: string | undefined;
    for (let seen = 0; seen < MAX_FOUND; seen += FOUND_PAGE) {
      const page = await provider.search(context, { ...query, pageSize: FOUND_PAGE, cursor });
      repeated(page.next, cursor);
      if (page.documents.some((d) => d.id === id && changedIn(d, query))) return true;
      if (!page.next) return false;
      cursor = page.next;
    }
    return false;
  };

  const read = defineCapability<Settings, typeof docsSearchInput, typeof docsSearchOutput>({
    ...docsSearchContract,

    async run(context, input) {
      const query = searched(context, input);
      if (!query) return { documents: [], next_cursor: null };
      if (!input.document) {
        const page = await provider.search(context, {
          ...query,
          pageSize: input.page_size,
          cursor: input.cursor,
        });
        repeated(page.next, input.cursor);
        return {
          documents: page.documents
            .filter((d) => changedIn(d, query))
            .map((d) => ({ ...d, body_text: null })),
          next_cursor: page.next,
        };
      }
      // Where reads are not kept (`keep.opens` needs them): only a document the
      // approved search finds is opened, never an id read directly.
      if (!(await found(context, query, input.document)))
        return { documents: [], next_cursor: null };
      const document = await provider.get(context, input.document, { text: true });
      return { documents: document ? [document] : [], next_cursor: null };
    },

    // Kept (D37): each listed document read again by its ID, with its text when
    // the read returned it, and one opened in full from a listing. A document
    // gone since is left out, so the core refuses the follow; one edited
    // since still opens.
    keep: {
      // `document` opens from a kept listing that has it.
      opens: 'document',
      async recall(context, _input, { ids, full }) {
        const documents = await bounded(ids, PROVIDER_CONCURRENCY, (id) =>
          provider.get(context, id, { text: full.includes(id) }),
        );
        return { documents: documents.filter((d) => d !== null), next_cursor: null };
      },
      full: (document) => document.body_text !== null,
      details: {
        fields: ['body_text', 'modified_at'],
        step: DOCUMENT_STEP,
        async open(context, _input, id) {
          const document = await provider.get(context, id, { text: true });
          if (!document)
            throw new ConnectorError('invalid_response', 'the document is no longer there');
          return document;
        },
      },
    },
  });

  const { create, append, replace, comment } = provider;
  const offered: Record<DocsAction, unknown> = { create, append, replace, comment };
  if (!ACTIONS.some((action) => offered[action])) return [read];

  return [
    read,
    defineCapability<Settings, typeof docsWriteInput, typeof docsWriteOutput>({
      ...docsWriteContract,
      approval: { ...docsWriteContract.approval, preview: docsWritePreview(provider.link) },

      async run(context, input) {
        const cannot = () =>
          new ConnectorError('invalid_input', `this service cannot ${input.action} documents`);
        if (input.action === 'create') {
          if (!create) throw cannot();
          const created = await create(context, {
            title: input.title ?? '',
            content: input.content ?? '',
          });
          return {
            document_id: created.id,
            url: provider.link(created.id),
            status: 'created' as const,
          };
        }
        const document = input.document!;
        const url = provider.link(document);
        if (input.action === 'comment') {
          if (!comment) throw cannot();
          const made = await comment(context, document, {
            text: input.content ?? '',
            quote: input.quote,
          });
          return { document_id: document, comment_id: made.id, url, status: 'commented' as const };
        }
        if (input.action === 'append') {
          if (!append) throw cannot();
          await append(context, document, input.content ?? '');
        } else {
          if (!replace) throw cannot();
          await replace(context, document, {
            find: input.find ?? '',
            replaceWith: input.replace_with ?? '',
            matchCase: input.match_case,
          });
        }
        return { document_id: document, url, status: 'edited' as const };
      },
    }),
  ];
}
