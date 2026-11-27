import type { Fetch } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import {
  documentText,
  driveQuery,
  endIndex,
  google,
  MAX_TEXT,
  type GoogleSettings,
} from '../src/index.ts';

const settings: GoogleSettings = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 's' };
const read = google.capabilities.find((c) => c.id === 'docs.search')!;
const write = google.capabilities.find((c) => c.id === 'docs.write')!;
const DOC = 'application/vnd.google-apps.document';

type Call = { url: URL; method: string; body: string | undefined; type: string | null };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake Google: `route` answers each request by method and path. */
function fake(route: (call: Call) => unknown) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const call = {
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
      type: headers.get('content-type'),
    };
    calls.push(call);
    const answer = route(call);
    return answer instanceof Response ? answer : json(answer);
  };
  return { fetch, calls };
}

const context = (fetch: Fetch) =>
  testContext({
    connector: google,
    settings,
    fetch,
    account: { subject: '1', label: 'owner@example.com' },
    accessToken: 'access-1',
    now: new Date('2026-10-19T12:00:00Z'),
  });

const file = (id: string, extra: object = {}) => ({
  id,
  name: `Doc ${id}`,
  mimeType: DOC,
  modifiedTime: '2026-10-01T09:00:00.000Z',
  webViewLink: `https://docs.google.com/document/d/${id}/edit?usp=drivesdk`,
  ...extra,
});

const paragraph = (text: string, style?: string, bullet = false) => ({
  paragraph: {
    elements: [{ textRun: { content: `${text}\n` } }],
    ...(style ? { paragraphStyle: { namedStyleType: style } } : {}),
    ...(bullet ? { bullet: { listId: 'l' } } : {}),
  },
});

describe('Drive search', () => {
  test('one quoted string, documents only, no trash', () => {
    expect(driveQuery(" it's a\\b ")).toBe(
      `fullText contains 'it\\'s a\\\\b' and mimeType = '${DOC}' and trashed = false`,
    );
  });

  test('last changed between the days asked, each included (D249)', () => {
    expect(driveQuery('budget', { from: '2026-05-20', to: '2026-11-30' })).toBe(
      `fullText contains 'budget' and mimeType = '${DOC}' and trashed = false and ` +
        "modifiedTime >= '2026-05-20T00:00:00' and modifiedTime < '2026-12-01T00:00:00'",
    );
    expect(driveQuery('budget', { from: '2026-05-20' })).toBe(
      `${driveQuery('budget')} and modifiedTime >= '2026-05-20T00:00:00'`,
    );
  });

  test("a search kept to the owner's window asks Drive for that time", async () => {
    const { fetch, calls } = fake(() => ({ files: [file('d1')] }));
    const out = await read.run(
      testContext({
        connector: google,
        settings,
        fetch,
        accessToken: 'access-1',
        now: new Date('2026-10-19T12:00:00Z'),
        window: { from: '2026-09-01', to: null },
      }),
      read.input.parse({ query_search: 'budget', modified_to: '2026-10-15' }),
    );
    expect(calls[0]!.url.searchParams.get('q')).toBe(
      driveQuery('budget', { from: '2026-09-01', to: '2026-10-15' }),
    );
    expect((out as { documents: unknown[] }).documents).toHaveLength(1);
  });
});

describe('document text', () => {
  test('headings, list items and tables as Markdown', () => {
    const text = documentText({
      body: {
        content: [
          { sectionBreak: {} },
          paragraph('Plan', 'TITLE'),
          paragraph('Goals', 'HEADING_2'),
          paragraph('Ship', undefined, true),
          paragraph('Plain words'),
          {
            table: {
              tableRows: [
                {
                  tableCells: [{ content: [paragraph('a|b')] }, { content: [paragraph('c')] }],
                },
              ],
            },
          },
        ],
      },
    });
    expect(text).toBe('# Plan\n## Goals\n- Ship\nPlain words\n| a\\|b | c |');
  });

  test('cuts a long document with a note', () => {
    const text = documentText({ body: { content: [paragraph('x'.repeat(MAX_TEXT + 5))] } });
    expect(text.startsWith('x'.repeat(MAX_TEXT))).toBe(true);
    expect(text).toMatch(/not shared: it is too long\.\]$/);
  });

  test('an append goes before the final newline', () => {
    expect(endIndex({ body: { content: [{ endIndex: 1 }, { endIndex: 42 }] } })).toBe(41);
    expect(() => endIndex({ body: { content: [] } })).toThrow('invalid_response');
  });
});

describe('read_doc', () => {
  test('lists the documents a search finds, newest first, without their text', async () => {
    const { fetch, calls } = fake(() => ({
      files: [file('d1'), file('s1', { mimeType: 'application/vnd.google-apps.spreadsheet' })],
      nextPageToken: 'p2',
    }));
    const out = await read.run(
      context(fetch),
      read.input.parse({ query_search: 'budget', page_size: 5 }),
    );
    expect(out).toEqual({
      documents: [
        {
          id: 'd1',
          title: 'Doc d1',
          url: 'https://docs.google.com/document/d/d1/edit?usp=drivesdk',
          modified_at: '2026-10-01T09:00:00.000Z',
          body_text: null,
        },
      ],
      next_cursor: 'p2',
    });
    const url = calls[0]!.url;
    expect(url.pathname).toBe('/drive/v3/files');
    expect(url.searchParams.get('q')).toBe(driveQuery('budget'));
    expect(url.searchParams.get('orderBy')).toBe('modifiedTime desc');
    expect(url.searchParams.get('pageSize')).toBe('5');
  });

  test('opens a document the search finds, as Markdown', async () => {
    const { fetch, calls } = fake(({ url }) => {
      if (url.pathname === '/drive/v3/files') return { files: [file('d0'), file('d1')] };
      if (url.pathname === '/drive/v3/files/d1') return file('d1');
      if (url.pathname === '/v1/documents/d1')
        return { body: { content: [paragraph('Hello', 'HEADING_1')] } };
      return json({ error: { code: 404 } }, 404);
    });
    const out = await read.run(
      context(fetch),
      read.input.parse({ query_search: 'budget', document: 'd1' }),
    );
    expect(out.documents).toEqual([expect.objectContaining({ id: 'd1', body_text: '# Hello' })]);
    // The search is re-run, so it is the search that releases the document.
    expect(calls[0]!.url.searchParams.get('q')).toBe(driveQuery('budget'));
  });

  test('never opens a document the search does not find', async () => {
    const { fetch, calls } = fake(({ url }) =>
      url.pathname === '/drive/v3/files' ? { files: [file('d0')] } : file('other'),
    );
    const out = await read.run(
      context(fetch),
      read.input.parse({ query_search: 'budget', document: 'other' }),
    );
    expect(out).toEqual({ documents: [], next_cursor: null });
    expect(calls).toHaveLength(1);
  });

  test('a follow reads the listed documents again by ID, never the search', async () => {
    const { fetch, calls } = fake(({ url }) =>
      url.pathname === '/drive/v3/files'
        ? { files: [file('d1'), file('d2')] }
        : url.pathname === '/drive/v3/files/d2'
          ? file('d2', { trashed: true })
          : file('d1'),
    );
    const input = read.input.parse({ query_search: 'budget' });
    const first = (await read.run(context(fetch), input)) as { documents: object[] };
    calls.length = 0;
    const again = await read.keep!.recall(context(fetch), input, { ids: ['d1', 'd2'], full: [] });
    // The trashed one is left out, so the core refuses the follow as changed.
    expect(again).toEqual({ documents: [first.documents[0]], next_cursor: null });
    expect(calls.map((c) => c.url.pathname)).toEqual(['/drive/v3/files/d1', '/drive/v3/files/d2']);
  });

  test('opens a listed document in full, the same document but for its text and date', async () => {
    const { fetch } = fake(({ url }) => {
      if (url.pathname === '/drive/v3/files') return { files: [file('d1')] };
      if (url.pathname === '/drive/v3/files/d1')
        return file('d1', { modifiedTime: '2026-10-19T09:00:00.000Z' });
      if (url.pathname === '/v1/documents/d1') return { body: { content: [paragraph('Hi')] } };
      return json({ error: { code: 404 } }, 404);
    });
    const input = read.input.parse({ query_search: 'budget' });
    const listed = ((await read.run(context(fetch), input)) as { documents: object[] })
      .documents[0] as Record<string, unknown>;
    const keep = read.keep!;
    expect(keep.full!(listed)).toBe(false);
    const opened = await keep.details!.open(context(fetch), input, 'd1');
    expect(opened).toMatchObject({ id: 'd1', body_text: 'Hi' });
    const without = (r: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(r).filter(([k]) => !keep.details!.fields.includes(k)));
    expect(without(opened)).toEqual(without(listed));
    await expect(keep.details!.open(context(fetch), input, 'gone')).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  test('approval covers the search or words that start with it (D248), not the document opened or the page', () => {
    expect(read.approval.rule).toEqual({
      match: 'exact',
      ignore: ['document', 'page_size', 'cursor'],
      narrower: { query_search: 'words', modified_from: 'from', modified_to: 'to' },
    });
  });
});

describe('write_doc', () => {
  test('refuses incomplete writes before anyone is asked', () => {
    const reasons = (input: object) =>
      write.input.safeParse(input).error?.issues.map((i) => i.message) ?? [];
    expect(reasons({ action: 'create' })).toEqual(['title_required']);
    expect(reasons({ action: 'append', content: 'x' })).toEqual(['document_required']);
    expect(reasons({ action: 'append', document: 'd1' })).toEqual(['text_required']);
    expect(reasons({ action: 'replace', document: 'd1', find: 'a' })).toEqual([
      'replacement_required',
    ]);
    expect(reasons({ action: 'append', document: 'd1', content: 'x', quote: 'q' })).toEqual([
      'quote_not_allowed',
    ]);
    expect(reasons({ action: 'append', document: '../x', content: 'x' })).toHaveLength(1);
  });

  test('create imports the Markdown as a Google Doc', async () => {
    const { fetch, calls } = fake(() => ({ id: 'new1', webViewLink: 'ignored' }));
    const out = await write.run(
      context(fetch),
      write.input.parse({ action: 'create', title: 'Notes', content: '# Hi' }),
    );
    expect(out).toEqual({
      document_id: 'new1',
      url: 'https://docs.google.com/document/d/new1/edit',
      status: 'created',
    });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url.href).toBe(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
    );
    expect(call.type).toMatch(/^multipart\/related; boundary=/);
    expect(call.body).toContain(JSON.stringify({ name: 'Notes', mimeType: DOC }));
    expect(call.body).toContain('content-type: text/markdown; charset=UTF-8\r\n\r\n# Hi\r\n');
  });

  test('append inserts a new line of text before the final newline', async () => {
    const { fetch, calls } = fake(({ method }) =>
      method === 'GET'
        ? { body: { content: [{ endIndex: 1 }, { endIndex: 10 }] } }
        : { documentId: 'd1' },
    );
    const out = await write.run(
      context(fetch),
      write.input.parse({ action: 'append', document: 'd1', content: 'More' }),
    );
    expect(out).toEqual({
      document_id: 'd1',
      url: 'https://docs.google.com/document/d/d1/edit',
      status: 'edited',
    });
    expect(calls[1]!.url.pathname).toBe('/v1/documents/d1:batchUpdate');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      requests: [{ insertText: { location: { index: 9 }, text: '\nMore' } }],
    });
  });

  test('replace changes every match, with match_case', async () => {
    const { fetch, calls } = fake(() => ({ documentId: 'd1' }));
    await write.run(
      context(fetch),
      write.input.parse({
        action: 'replace',
        document: 'd1',
        find: 'Q3',
        replace_with: 'Q4',
        match_case: false,
      }),
    );
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      requests: [
        {
          replaceAllText: { containsText: { text: 'Q3', matchCase: false }, replaceText: 'Q4' },
        },
      ],
    });
  });

  test('a replace answered for another document is not reported as done', async () => {
    const { fetch } = fake(() => ({ documentId: 'other' }));
    await expect(
      write.run(
        context(fetch),
        write.input.parse({ action: 'replace', document: 'd1', find: 'a', replace_with: 'b' }),
      ),
    ).rejects.toThrow('invalid_response');
  });

  test('a comment is refused before Google is asked: commenting would need full Drive access', async () => {
    const { fetch, calls } = fake(() => ({ id: 'c1' }));
    await expect(
      write.run(
        context(fetch),
        write.input.parse({ action: 'comment', document: 'd1', content: 'Why?', quote: 'Q3' }),
      ),
    ).rejects.toThrow('invalid_input');
    expect(calls).toHaveLength(0);
  });

  test('the owner sees what the write does before confirming it', () => {
    expect(
      write.approval.preview!({
        action: 'replace',
        document: 'd1',
        find: 'Q3',
        replace_with: 'Q4',
        match_case: true,
      }),
    ).toEqual([
      { label: 'Action', value: 'Replace text in a document' },
      { label: 'Document', value: 'https://docs.google.com/document/d/d1/edit' },
      { label: 'Find', value: 'Q3' },
      { label: 'Replace with', value: 'Q4' },
      { label: 'Match case', value: 'Yes' },
    ]);
  });
});
