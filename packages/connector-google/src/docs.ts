/**
 * Google Docs, the client API's `google_docs` connector (`contracts/catalog`),
 * as a `DocsProvider`: finding documents is a Drive search, opening one is the
 * Docs API document as Markdown, and writing is Drive's Markdown import and
 * the Docs API. It has no comments, which would need full Drive access.
 */
import {
  ConnectorError,
  cutText,
  type DocsProvider,
  type DocsQuery,
  type DocumentRecord,
  type RunContext,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import type { GoogleSettings } from './settings.ts';

export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
export const DOCS_API = 'https://docs.googleapis.com/v1/documents';
export const DOCUMENT_TYPE = 'application/vnd.google-apps.document';
export {
  ACTIONS,
  docsSearchInput,
  docsSearchOutput,
  docsWriteInput,
  docsWriteOutput,
  MAX_FOUND,
  MAX_TEXT,
} from '@embassys/connector-sdk';
const FILE_FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,trashed';
const HEADINGS: Record<string, string> = {
  TITLE: '#',
  SUBTITLE: '##',
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`HEADING_${n}`, '#'.repeat(n)])),
};

/** A document's link from its ID. */
export function documentLink(id: string): string {
  return `https://docs.google.com/document/d/${encodeURIComponent(id)}/edit`;
}

/** The day after `day` (YYYY-MM-DD), as the start of that day in UTC. */
function nextDay(day: string): string {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 19);
}

/**
 * The Drive search for words in a document's title or text: one quoted
 * string, documents only, no trash, and last changed between the days asked,
 * each included (UTC, as Drive reads a time without an offset).
 */
export function driveQuery(words: string, days: { from?: string; to?: string } = {}): string {
  const escaped = words.trim().replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  if (!escaped) throw new ConnectorError('invalid_input', 'invalid_query');
  const changed = [
    ...(days.from ? [`modifiedTime >= '${days.from}T00:00:00'`] : []),
    ...(days.to ? [`modifiedTime < '${nextDay(days.to)}'`] : []),
  ];
  return [
    `fullText contains '${escaped}'`,
    `mimeType = '${DOCUMENT_TYPE}'`,
    'trashed = false',
    ...changed,
  ].join(' and ');
}

interface Block {
  paragraph?: {
    elements?: { textRun?: { content?: string } }[];
    paragraphStyle?: { namedStyleType?: string };
    bullet?: unknown;
  };
  table?: { tableRows?: { tableCells?: { content?: Block[] }[] }[] };
  tableOfContents?: { content?: Block[] };
}

function blocks(content: Block[] | undefined, lines: string[]) {
  for (const block of content ?? []) {
    if (block.paragraph) {
      const text = (block.paragraph.elements ?? [])
        .map((e) => (typeof e.textRun?.content === 'string' ? e.textRun.content : ''))
        .join('')
        .replace(/\n+$/, '');
      const style = block.paragraph.paragraphStyle?.namedStyleType;
      if (block.paragraph.bullet != null && text) lines.push(`- ${text}`);
      else if (style && HEADINGS[style] && text) lines.push(`${HEADINGS[style]} ${text}`);
      else lines.push(text);
    } else if (block.table) {
      for (const row of block.table.tableRows ?? []) {
        const cells = (row.tableCells ?? []).map((cell) => {
          const inner: string[] = [];
          blocks(cell.content, inner);
          return inner.filter(Boolean).join(' ').replace(/\|/g, '\\|');
        });
        lines.push(`| ${cells.join(' | ')} |`);
      }
    } else if (block.tableOfContents) {
      blocks(block.tableOfContents.content, lines);
    }
  }
}

/** A Docs API document's text, with headings, list items and tables as Markdown. */
export function documentText(document: unknown): string {
  if (typeof document !== 'object' || document === null || !('body' in document))
    throw new ConnectorError('invalid_response', 'documents.get');
  const body = document.body as { content?: Block[] } | null;
  if (typeof body !== 'object' || body === null)
    throw new ConnectorError('invalid_response', 'documents.get');
  const lines: string[] = [];
  blocks(body.content, lines);
  return cutText(lines.join('\n').replace(/^\n+|\n+$/g, ''));
}

/** Where text added at the end of a document goes: before its final newline (`google_docs_end_index`). */
export function endIndex(document: unknown): number {
  const content = (document as { body?: { content?: { endIndex?: unknown }[] } } | null)?.body
    ?.content;
  const last = Array.isArray(content) ? content.at(-1)?.endIndex : undefined;
  if (typeof last !== 'number' || !Number.isInteger(last) || last < 2)
    throw new ConnectorError('invalid_response', 'documents.get');
  return last - 1;
}

const driveFile = z.object({
  id: z.string(),
  name: z.string().default(''),
  mimeType: z.string().optional(),
  modifiedTime: z.string().optional(),
  webViewLink: z.string().optional(),
  trashed: z.boolean().optional(),
});
type DriveFile = z.infer<typeof driveFile>;
const filesPage = z.object({
  files: z.array(driveFile).default([]),
  nextPageToken: z.string().optional(),
});

function toDocument(file: DriveFile, text: string | null): DocumentRecord {
  return {
    id: file.id,
    title: file.name,
    url: file.webViewLink ?? documentLink(file.id),
    modified_at: file.modifiedTime ?? '',
    body_text: text,
  };
}

async function listFiles(
  context: RunContext<GoogleSettings>,
  query: DocsQuery,
  pageSize: number,
  cursor: string | undefined,
  fields: string,
) {
  const url = new URL(`${DRIVE_API}/files`);
  url.searchParams.set(
    'q',
    driveQuery(query.query, {
      ...(query.modifiedFrom ? { from: query.modifiedFrom } : {}),
      ...(query.modifiedTo ? { to: query.modifiedTo } : {}),
    }),
  );
  url.searchParams.set('orderBy', 'modifiedTime desc');
  url.searchParams.set('pageSize', String(pageSize));
  url.searchParams.set('fields', `nextPageToken,files(${fields})`);
  if (cursor) url.searchParams.set('pageToken', cursor);
  const page = await context.http.json(url, { schema: filesPage, what: 'files.list' });
  const next = page.nextPageToken ?? null;
  if (next !== null && next === cursor)
    throw new ConnectorError('invalid_response', 'page token repeated');
  return { files: page.files, next };
}

/** A Google Doc by its ID, or null when it is gone, trashed or not a document. */
async function documentFile(
  context: RunContext<GoogleSettings>,
  id: string,
): Promise<DriveFile | null> {
  const file = await context.http.json(
    `${DRIVE_API}/files/${encodeURIComponent(id)}?fields=${FILE_FIELDS}`,
    { schema: driveFile, gone: 'null', what: 'files.get' },
  );
  if (file === null) return null;
  if (file.id !== id || file.trashed || file.mimeType !== DOCUMENT_TYPE) return null;
  return file;
}

/** A document's text as Markdown. */
async function documentBody(context: RunContext<GoogleSettings>, id: string): Promise<string> {
  // A document's text may be 8 MB, where other answers get 1 MiB.
  return documentText(
    await context.http.json(`${DOCS_API}/${encodeURIComponent(id)}`, { maxBytes: 8_000_000 }),
  );
}

/** Google Docs as a documents provider: the SDK builds `read_doc` and `write_doc` from it. */
export const googleDocs: DocsProvider<GoogleSettings> = {
  link: documentLink,

  async search(context, { pageSize, cursor, ...query }) {
    const page = await listFiles(context, query, pageSize, cursor, FILE_FIELDS);
    return {
      documents: page.files
        .filter((f) => !f.trashed && (f.mimeType ?? DOCUMENT_TYPE) === DOCUMENT_TYPE)
        .map((f) => toDocument(f, null)),
      next: page.next,
    };
  },

  async get(context, id, { text }) {
    const file = await documentFile(context, id);
    if (!file) return null;
    return toDocument(file, text ? await documentBody(context, id) : null);
  },

  // Drive's Markdown import: a multipart body, not JSON.
  async create(context, { title, content }) {
    const upload = multipart({ name: title, mimeType: DOCUMENT_TYPE }, content);
    const created = await context.http.json(
      `${DRIVE_UPLOAD}?uploadType=multipart&fields=id,webViewLink`,
      {
        method: 'POST',
        body: upload.body,
        headers: { 'content-type': upload.type },
        schema: driveFile,
        what: 'files.create',
      },
    );
    return { id: created.id };
  },

  async append(context, document, text) {
    const id = encodeURIComponent(document);
    const at = endIndex(
      await context.http.json(
        `${DOCS_API}/${id}?fields=${encodeURIComponent('body.content.endIndex')}`,
      ),
    );
    await batchUpdate(context, document, {
      insertText: { location: { index: at }, text: `\n${text}` },
    });
  },

  async replace(context, document, { find, replaceWith, matchCase }) {
    await batchUpdate(context, document, {
      replaceAllText: { containsText: { text: find, matchCase }, replaceText: replaceWith },
    });
  },
};

function multipart(metadata: object, markdown: string) {
  const boundary = `embassy-${crypto.randomUUID()}`;
  const body =
    `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\ncontent-type: text/markdown; charset=UTF-8\r\n\r\n${markdown}\r\n--${boundary}--`;
  return { body, type: `multipart/related; boundary=${boundary}` };
}

/** One Docs API change to a document, which must answer for that document. */
async function batchUpdate(
  context: RunContext<GoogleSettings>,
  document: string,
  request: object,
): Promise<void> {
  const done = z.object({ documentId: z.string() }).safeParse(
    await context.http.json(`${DOCS_API}/${encodeURIComponent(document)}:batchUpdate`, {
      method: 'POST',
      json: { requests: [request] },
    }),
  );
  if (!done.success || done.data.documentId !== document)
    throw new ConnectorError('invalid_response', 'documents.batchUpdate');
}
