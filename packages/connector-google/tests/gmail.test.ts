import { flattenMarkup, parseSearch, type Fetch } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { describe, expect, test } from 'vite-plus/test';
import { google, gmailQuery, plainMessage, type GoogleSettings } from '../src/index.ts';

const settings: GoogleSettings = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 's' };
const read = google.capabilities.find((c) => c.id === 'email.search')!;
const send = google.capabilities.find((c) => c.id === 'email.send')!;

type Call = { url: URL; init: RequestInit | undefined };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const b64 = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

/** A fake Gmail: list answers with ids, get answers from `messages`. */
function fakeGmail(ids: string[], messages: Record<string, unknown>, nextPageToken?: string) {
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    if (url.pathname.endsWith('/messages'))
      return json({ messages: ids.map((id) => ({ id })), nextPageToken });
    const id = decodeURIComponent(url.pathname.split('/').pop()!);
    return messages[id] ? json(messages[id]) : json({ error: { code: 404 } }, 404);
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

function message(id: string, headers: Record<string, string>, payload: object = {}) {
  return {
    id,
    threadId: `t-${id}`,
    snippet: `snippet ${id}`,
    internalDate: String(Date.parse('2026-03-04T09:00:00Z')),
    payload: {
      mimeType: 'multipart/mixed',
      headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      ...payload,
    },
  };
}

describe('Gmail search', () => {
  // Shared vectors, so both implementations send Gmail the same search.
  test.each([
    ['invoice', '"invoice"'],
    [
      'from:billing@acme.com subject:"March invoice"',
      '(from:"billing@acme.com" OR subject:"March invoice")',
    ],
    [
      'from:a@b.com AND (receipt OR invoice) -spam',
      '(from:"a@b.com" ("receipt" OR "invoice") -("spam"))',
    ],
    ['-"out of office" +invoice', '("invoice" -("out of office"))'],
    ['to:Me@X.com || cc:me@x.com', '(to:"me@x.com" OR cc:"me@x.com")'],
    [
      'subject:report && date:[2026-01-01 TO 2026-01-31]',
      '(subject:"report" (after:1767225599 before:1769904000))',
    ],
  ])('%s → %s', (query, expected) => {
    expect(gmailQuery(parseSearch(query))).toBe(expected);
  });
});

describe('read_email', () => {
  test('searches Gmail, sends bodies with the first five and snippets after', async () => {
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    const messages = Object.fromEntries(
      ids.map((id) => [
        id,
        message(
          id,
          {
            From: 'Billing <billing@acme.com>',
            To: 'Owner <owner@example.com>, b@example.com',
            Subject: `Invoice ${id}`,
          },
          {
            parts: [
              { mimeType: 'text/plain', body: { data: b64(`Hello ${id}`) } },
              {
                mimeType: 'application/pdf',
                filename: 'invoice.pdf',
                body: { attachmentId: `a-${id}`, size: 1234 },
              },
            ],
          },
        ),
      ]),
    );
    const { fetch, calls } = fakeGmail(ids, messages, 'page-2');
    const input = read.input.parse({ query_search: 'from:billing@acme.com invoice', page_size: 6 });
    expect(input.query_search).toBe('from:billing@acme.com OR invoice');
    const result = (await read.run(context(fetch), input)) as {
      messages: Record<string, unknown>[];
      next_cursor: string | null;
    };

    const list = calls[0]!.url;
    expect(list.pathname).toBe('/gmail/v1/users/me/messages');
    expect(list.searchParams.get('q')).toBe('(from:"billing@acme.com" OR "invoice")');
    expect(list.searchParams.get('maxResults')).toBe('6');
    const formats = calls.slice(1).map((c) => c.url.searchParams.get('format'));
    expect(formats).toEqual(['full', 'full', 'full', 'full', 'full', 'metadata']);
    expect(calls[6]!.url.searchParams.getAll('metadataHeaders')).toEqual([
      'From',
      'To',
      'Cc',
      'Subject',
      'Date',
    ]);
    expect(result.next_cursor).toBe('page-2');
    expect(result.messages[0]).toEqual({
      id: 'm1',
      from: 'billing@acme.com',
      subject: 'Invoice m1',
      received_at: '2026-03-04T09:00:00.000Z',
      to: ['owner@example.com', 'b@example.com'],
      cc: [],
      snippet: 'snippet m1',
      body_text: 'Hello m1',
      body_html: null,
      attachments: [{ filename: 'invoice.pdf', media_type: 'application/pdf', size_bytes: 1234 }],
    });
    expect(result.messages[5]).toMatchObject({ id: 'm6', body_text: null });
  });

  test('is kept by ID: the same messages again, and one opened in full', async () => {
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    const messages = Object.fromEntries(
      ids.map((id) => [
        id,
        message(
          id,
          { From: 'billing@acme.com', Subject: `Invoice ${id}` },
          { parts: [{ mimeType: 'text/plain', body: { data: b64(`Hello ${id}`) } }] },
        ),
      ]),
    );
    const { fetch, calls } = fakeGmail(ids, messages, 'page-2');
    const input = read.input.parse({ query_search: 'from:billing@acme.com', page_size: 6 });
    const result = (await read.run(context(fetch), input)) as {
      messages: Record<string, unknown>[];
    };
    const keep = read.keep!;
    const full = result.messages.filter((m) => keep.full!(m)).map((m) => String(m.id));
    expect(full).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    calls.length = 0;
    const again = await keep.recall(context(fetch), input, { ids, full });
    expect(again).toEqual({ messages: result.messages, next_cursor: null });
    // Only the messages kept, by ID: no new search.
    expect(calls.some((c) => c.url.pathname.endsWith('/messages'))).toBe(false);
    const opened = await keep.details!.open(context(fetch), input, 'm6');
    expect(opened).toMatchObject({ id: 'm6', body_text: 'Hello m6' });
    const without = (m: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(m).filter(([k]) => !keep.details!.fields.includes(k)));
    expect(without(opened)).toEqual(without(result.messages[5]!));
    // A message that no longer matches the search does not open.
    messages.m6 = message('m6', { From: 'x@y.com', Subject: 'Other' });
    await expect(keep.details!.open(context(fetch), input, 'm6')).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  test("hands over a kept message's attachment, read again by Gmail's ID", async () => {
    const pdf = 'pretend pdf bytes';
    const messages: Record<string, unknown> = {
      m1: message(
        'm1',
        { From: 'billing@acme.com', Subject: 'Invoice' },
        {
          parts: [
            { mimeType: 'text/plain', body: { data: b64('Hello') } },
            {
              mimeType: 'application/pdf',
              filename: 'invoice.pdf',
              body: { attachmentId: 'a-1', size: pdf.length },
            },
          ],
        },
      ),
      'a-1': { size: pdf.length, data: b64(pdf) },
    };
    const { fetch, calls } = fakeGmail(['m1'], messages);
    const input = read.input.parse({ query_search: 'from:billing@acme.com' });
    const files = read.keep!.files!;
    const { record, file } = await files.read(context(fetch), input, 'm1', 0);
    expect(record).toMatchObject({ id: 'm1', body_text: 'Hello' });
    expect(file).toMatchObject({
      filename: 'invoice.pdf',
      mimeType: 'application/pdf',
      size: pdf.length,
    });
    expect(new TextDecoder().decode(await file!.content())).toBe(pdf);
    expect(calls.at(-1)!.url.pathname).toBe('/gmail/v1/users/me/messages/m1/attachments/a-1');
    expect((await files.read(context(fetch), input, 'm1', 1)).file).toBeNull();
    // Bytes that are not the size Gmail listed are not handed over.
    messages['a-1'] = { data: b64(`${pdf}!`) };
    await expect(file!.content()).rejects.toMatchObject({ reason: 'invalid_response' });
    // Nor is anything from a message that no longer matches the search.
    messages.m1 = message('m1', { From: 'x@y.com', Subject: 'Other' });
    await expect(files.read(context(fetch), input, 'm1', 0)).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  test('drops a message Gmail returned that the field clauses rule out', async () => {
    const { fetch } = fakeGmail(['ok', 'wrong'], {
      ok: message('ok', { From: 'a@x.com', Subject: 'hi' }),
      wrong: message('wrong', { From: 'eve@evil.com', Subject: 'hi' }),
    });
    const result = (await read.run(
      context(fetch),
      read.input.parse({ query_search: 'from:a@x.com' }),
    )) as { messages: { id: string }[] };
    expect(result.messages.map((m) => m.id)).toEqual(['ok']);
  });

  test('reads HTML-only mail as text and cuts long bodies', async () => {
    const html = '<style>p{}</style><p>Hi <b>there</b></p><script>evil()</script>after';
    const long = 'x'.repeat(20_001);
    const { fetch } = fakeGmail(['h', 'l'], {
      h: message('h', {}, { parts: [{ mimeType: 'text/html', body: { data: b64(html) } }] }),
      l: message('l', {}, { mimeType: 'text/plain', body: { data: b64(long) } }),
    });
    const result = (await read.run(context(fetch), read.input.parse({ query_search: 'hi' }))) as {
      messages: { body_text: string }[];
    };
    expect(result.messages[0]).toMatchObject({ body_text: 'Hi there\n\nafter' });
    expect(result.messages[1]!.body_text).toHaveLength(20_000);
    expect(flattenMarkup('a&nbsp;&amp;<br>b')).toBe('a &\nb');
  });

  test("an HTML-only message's links are Markdown links; a plain message keeps its addresses", async () => {
    const html = '<p>Your <a href="https://example.com/r?id=1&amp;k=2">receipt</a> is ready.</p>';
    const plain = 'Your receipt <https://example.com/r?id=1> is ready.';
    const { fetch } = fakeGmail(['h', 'p'], {
      h: message('h', {}, { parts: [{ mimeType: 'text/html', body: { data: b64(html) } }] }),
      p: message('p', {}, { mimeType: 'text/plain', body: { data: b64(plain) } }),
    });
    const result = (await read.run(context(fetch), read.input.parse({ query_search: 'hi' }))) as {
      messages: { body_text: string }[];
    };
    expect(result.messages[0]!.body_text).toBe(
      'Your [receipt](https://example.com/r?id=1&k=2) is ready.',
    );
    // A plain body is the provider's own text; the core's flattening keeps its link (D238, D241).
    expect(flattenMarkup(result.messages[1]!.body_text)).toBe(
      'Your receipt https://example.com/r?id=1 is ready.',
    );
  });

  test('refuses unsupported searches with the reason', () => {
    const refused = read.input.safeParse({ query_search: 'body:secret' });
    expect(refused.error?.issues[0]?.message).toBe('query_field_unsupported');
  });

  test('approval covers that search or a narrower one (D248), newest first across accounts', () => {
    expect(read.approval.rule).toEqual({
      match: 'exact',
      ignore: ['page_size', 'cursor'],
      narrower: { query_search: 'search' },
    });
    expect(read.list).toMatchObject({
      records: 'messages',
      orderBy: 'received_at',
      descending: true,
    });
    expect(read.toolName).toBe('read_email');
  });
});

const unb64 = (raw: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(raw.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
  );

describe('send_email', () => {
  test('sends one plain-text message through Gmail and returns its id', async () => {
    const calls: { url: string; body: string }[] = [];
    const fetch = async (input: Request | string | URL, init?: RequestInit) => {
      calls.push({
        url: input instanceof Request ? input.url : input.toString(),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return json({ id: 'sent-1', threadId: 't1' });
    };
    const out = await send.run(
      context(fetch),
      send.input.parse({
        to: ' Ann@Example.com ',
        subject: 'Café plans',
        body: 'Hi Ann,\nSee you.',
      }),
    );
    expect(out).toEqual({ message_id: 'sent-1', status: 'sent' });
    expect(calls[0]!.url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    const raw = (JSON.parse(calls[0]!.body) as { raw: string }).raw;
    expect(raw).not.toMatch(/[+/=]/);
    const message = unb64(raw);
    expect(message).toContain('To: ann@example.com\r\n');
    expect(message).toContain(`Subject: =?UTF-8?B?${btoa('Caf\u00c3\u00a9 plans')}?=\r\n`);
    expect(message).toContain('Content-Type: text/plain; charset=UTF-8\r\n');
    expect(unb64(message.split('\r\n\r\n')[1]!.replace(/\r\n/g, ''))).toBe('Hi Ann,\r\nSee you.');
  });

  test('a long body is wrapped at 76 characters', () => {
    const message = plainMessage('a@b.co', 'S', 'x'.repeat(300));
    const lines = message.split('\r\n\r\n')[1]!.split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => l.length <= 76)).toBe(true);
  });

  test('refuses a second header hidden in the subject, and a bad address', () => {
    expect(
      send.input.safeParse({ to: 'a@b.co', subject: 'Hi\r\nBcc: x@y.z', body: 'b' }).error
        ?.issues[0]?.message,
    ).toBe('subject_invalid');
    expect(
      send.input.safeParse({ to: 'not an address', subject: 'Hi', body: 'b' }).error?.issues[0]
        ?.message,
    ).toBe('to_invalid');
  });

  test('approval covers the recipient; the owner sees the message before it goes', () => {
    expect(send.approval.rule).toEqual({ match: 'recipients', to: 'to' });
    expect(send.approval.preview!({ to: 'a@b.co', subject: 'Hi', body: 'Text' })).toEqual([
      { label: 'To', value: 'a@b.co' },
      { label: 'Subject', value: 'Hi' },
      { label: 'Message', value: 'Text' },
    ]);
    expect(
      send.approval.preview!({
        to: 'a@b.co',
        subject: 'Hi',
        body: 'Text',
        attachments: [{ filename: 'report.pdf', media_type: 'application/pdf', size_bytes: 2048 }],
      }),
    ).toEqual([
      { label: 'To', value: 'a@b.co' },
      { label: 'Subject', value: 'Hi' },
      { label: 'Message', value: 'Text' },
      { label: 'Attachments', value: 'report.pdf (2 KB)' },
    ]);
  });

  test('sends multipart/mixed over uploadType=media when staged attachments are resolved', async () => {
    const calls: { url: string; contentType: string | null; body: string }[] = [];
    const fetch = async (input: Request | string | URL, init?: RequestInit) => {
      calls.push({
        url: input instanceof Request ? input.url : input.toString(),
        contentType: new Headers(init?.headers).get('content-type'),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return json({ id: 'sent-2', threadId: 't2' });
    };
    const uploadId = '0195f200-0000-7000-8000-000000000001';
    const bytes = new TextEncoder().encode('col1,col2\n1,2\n');
    const out = await send.run(
      testContext({
        settings,
        fetch,
        connector: google,
        uploads: [
          {
            id: uploadId,
            filename: 'résumé.csv',
            mediaType: 'text/csv',
            sizeBytes: bytes.byteLength,
            sha256: 'abc',
            content: async () => bytes,
          },
        ],
      }),
      send.input.parse({
        to: 'ann@example.com',
        subject: 'Report',
        body: 'Attached.',
        attachment_ids: [uploadId],
      }),
    );
    expect(out).toEqual({
      message_id: 'sent-2',
      status: 'sent',
      attachments: [
        { filename: 'résumé.csv', media_type: 'text/csv', size_bytes: bytes.byteLength },
      ],
    });
    expect(calls[0]!.url).toBe(
      'https://www.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media',
    );
    expect(calls[0]!.contentType).toBe('message/rfc822');
    expect(calls[0]!.body).toContain('Content-Type: multipart/mixed; boundary="embassy-');
    expect(calls[0]!.body).toContain('Content-Type: text/csv; name="r_sum_.csv"');
    expect(calls[0]!.body).toContain(
      'Content-Disposition: attachment; filename="r_sum_.csv"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.csv',
    );
    expect(calls[0]!.body).toContain(btoa('col1,col2\n1,2\n'));
  });

  test('validates attachment metadata and rejects both attachments and attachment_ids together', () => {
    expect(
      send.input.safeParse({
        to: 'ann@example.com',
        subject: 'Hi',
        body: 'Body',
        attachments: [{ filename: '../evil.pdf', media_type: 'application/pdf', size_bytes: 10 }],
      }).success,
    ).toBe(false);
    expect(
      send.input.safeParse({
        to: 'ann@example.com',
        subject: 'Hi',
        body: 'Body',
        attachments: [{ filename: 'a.pdf', media_type: 'application/pdf', size_bytes: 10 }],
        attachment_ids: ['0195f200-0000-7000-8000-000000000001'],
      }).success,
    ).toBe(false);
  });
});
