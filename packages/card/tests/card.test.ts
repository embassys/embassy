import { EMBASSYS_WORDMARK } from '@embassys/design/wordmark';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { describe, expect, test } from 'vite-plus/test';
import {
  CARD_DESCRIPTION,
  CARD_HTML,
  CARD_TITLE,
  CARD_COMPACT_HTML,
  CARD_COMPACT_URI,
  CARD_URI,
  cardHtml,
  fromEmbassy,
  versionJson,
} from '../src/index.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

describe('the bundle', () => {
  test(
    'src/card.ts is built from app/ (run `pnpm --filter @embassys/card build`)',
    { timeout: 30_000 },
    async () => {
      const committed = await readFile(new URL('../src/card.ts', import.meta.url), 'utf8');
      // Built in its own process, as `pnpm build` builds it.
      const { stdout: built } = await promisify(execFile)(
        process.execPath,
        [new URL('../scripts/build.ts', import.meta.url).pathname, '--print'],
        { maxBuffer: 16 * 1024 * 1024 },
      );
      // Compared by digest: a failure prints two lines, not two bundles.
      expect(digest(committed)).toBe(digest(built));
    },
  );

  test('is one resource that loads nothing', () => {
    expect(CARD_HTML).not.toMatch(/<script[^>]+src=/);
    expect(CARD_HTML).not.toMatch(/<link[^>]+href=/);
    expect(CARD_HTML).toMatch(/<meta name="embassys-app-build" content="[0-9a-f]{16}">/);
    expect(CARD_URI).toMatch(/^ui:\/\/embassys\/request-[0-9a-f]{16}\.html$/);
    expect(JSON.parse(versionJson())).toMatchObject({ schema_version: 1, resource_uri: CARD_URI });
    expect(JSON.parse(versionJson('compact'))).toMatchObject({ resource_uri: CARD_COMPACT_URI });
  });
  test('comes readable and compact: one card, two builds (D286)', () => {
    expect(CARD_COMPACT_URI).toMatch(/^ui:\/\/embassys\/request-[0-9a-f]{16}\.html$/);
    expect(CARD_COMPACT_URI).not.toBe(CARD_URI);
    expect(cardHtml(undefined, 'compact')).toBe(CARD_COMPACT_HTML);
    expect(cardHtml('Acme', 'compact')).toContain('<title>Acme request</title>');
    // Readable: no line a reviewer cannot read. Each under what Claude's directory allows a page.
    expect(Math.max(...CARD_HTML.split('\n').map((line) => line.length))).toBeLessThan(4000);
    for (const html of [CARD_HTML, CARD_COMPACT_HTML]) {
      expect(new TextEncoder().encode(html).length).toBeLessThan(2 * 1024 * 1024);
      // Nothing a directory's scan could take for a payment form.
      expect(html).not.toMatch(/credit card|card number|<input|<form/i);
    }
  });
  test("names the server's brand, else Embassys'", () => {
    expect(CARD_TITLE).toBe('Embassys request');
    expect(CARD_DESCRIPTION).toMatch(/^Shows the progress of an Embassys request/);
    expect(cardHtml()).toBe(CARD_HTML);
    const html = cardHtml('Acme & Co');
    expect(html).toContain('<meta name="embassys-brand" content="Acme &amp; Co">');
    expect(html).toContain('<title>Acme &amp; Co request</title>');
    expect(html).toContain('Connecting to Acme &amp; Co');
    expect(html).not.toContain('Connecting to Embassys');
    // Its name as the wordmark: Embassys' outlines only with Embassys' wordmark (D113).
    expect(html).toContain('<meta name="embassys-wordmark" content="text">');
    expect(cardHtml({ name: 'Embassys', wordmark: EMBASSYS_WORDMARK })).toBe(CARD_HTML);
    expect(cardHtml({ name: 'Embassys' })).toContain('content="text"');
    const named = cardHtml({ name: 'Acme', wordmark: EMBASSYS_WORDMARK });
    expect(named).toContain('<meta name="embassys-brand" content="Acme">');
    expect(named).not.toContain('<meta name="embassys-wordmark"');
  });
});

const owner = { email: 'olive@example.com', username: 'olive', name: 'Olive Owner' };
const lunch = {
  id: 'e1',
  title: 'Lunch',
  time: {
    kind: 'timed',
    start: '2026-10-18T12:00:00.000Z',
    end: '2026-10-18T13:00:00.000Z',
    timezone: 'Europe/Berlin',
  },
  status: 'confirmed',
  description: null,
  location: 'Cafe',
  attendees: ['pat@example.com'],
  meeting_url: 'https://meet.google.com/abc-defg-hij',
  account: 'olive@gmail.com',
  accountId: 'c1',
};
/** A busy block: the card's busy-only fields and the ID. */
const busy = {
  id: 'e1',
  time: lunch.time,
  status: 'confirmed',
  account: 'olive@gmail.com',
  accountId: 'c1',
};

describe('Embassy results in the card shapes', () => {
  test('a calendar read', () => {
    const result = fromEmbassy({
      structuredContent: {
        from: '2026-10-18T00:00:00Z',
        to: '2026-10-19T00:00:00Z',
        events: [lunch],
        nextCursor: null,
        skippedAccounts: [{ account: 'work', accountId: 'c2', reason: 'reconnect_required' }],
        status: 'succeeded',
        owner,
        request_id: 'r1',
        access_once: false,
        access_until: null,
      },
    });
    expect(result.structuredContent).toEqual({
      status: 'succeeded',
      stage: 'complete',
      terminal: true,
      owner: { handle: 'olive', display_name: 'Olive Owner' },
      request_id: 'r1',
      access_once: false,
      access_until: null,
      data: {
        records: [
          {
            id: 'e1',
            title: 'Lunch',
            time: lunch.time,
            status: 'confirmed',
            description: null,
            location: 'Cafe',
            attendees: ['pat@example.com'],
            meeting_url: 'https://meet.google.com/abc-defg-hij',
            account: 'olive@gmail.com',
            account_id: 'c1',
          },
        ],
        next_cursor: null,
        skipped_accounts: [
          { account: 'work', account_id: 'c2', reason: 'connection_inactive:needs_reauth' },
        ],
      },
      view: {
        kind: 'calendar.events',
        window: { start: '2026-10-18T00:00:00Z', end: '2026-10-19T00:00:00Z' },
      },
    });
  });

  test('busy times only have no titles, and all-day events are dates', () => {
    const day = {
      kind: 'all_day',
      start_date: '2026-10-18',
      end_date: '2026-10-19',
      timezone: 'UTC',
    };
    const result = fromEmbassy({
      structuredContent: {
        events: [{ ...busy, time: day }],
        status: 'succeeded',
        owner,
      },
    });
    const records = (result.structuredContent as { data: { records: unknown[] } }).data.records;
    expect(records).toEqual([
      {
        id: 'e1',
        time: day,
        status: 'confirmed',
        account: 'olive@gmail.com',
        account_id: 'c1',
      },
    ]);
  });

  test("a kept email read names its execution and which bodies wait in the card's view", () => {
    const details = [
      { index: 0, state: 'loaded' },
      { index: 1, state: 'deferred' },
    ];
    const result = fromEmbassy({
      structuredContent: {
        messages: [
          { id: 'm1', subject: 'Hi', body: 'Hello' },
          { id: 'm2', subject: 'Later' },
        ],
        nextCursor: null,
        status: 'succeeded',
        owner,
        execution_id: 'x1',
        expires_at: '2026-10-17T12:10:00.000Z',
        record_details: details,
      },
    });
    expect(result.structuredContent).toMatchObject({
      execution_id: 'x1',
      expires_at: '2026-10-17T12:10:00.000Z',
      data: { records: [{ id: 'm1', body_text: 'Hello' }, { id: 'm2' }] },
      view: { kind: 'email.search', record_details: details },
    });
    expect(result.structuredContent).not.toHaveProperty('record_details');
  });

  test('a calendar write shows the event it added', () => {
    const result = fromEmbassy({
      structuredContent: { event: lunch, status: 'succeeded', owner, review_id: 'w1' },
    });
    expect(result.structuredContent).toMatchObject({
      status: 'succeeded',
      execution_id: 'w1',
      data: { status: 'created', event_id: 'e1', written: { id: 'e1', title: 'Lunch' } },
      view: { kind: 'calendar.create_event' },
    });
  });

  test('a waiting request is at the permission stage', () => {
    const continuation = {
      tool: 'read_calendar',
      arguments: { target: 'olive', request_id: 'r1' },
    };
    const result = fromEmbassy({
      structuredContent: {
        status: 'waiting',
        request_id: 'r1',
        owner,
        terminal: false,
        continuation,
      },
    });
    expect(result.structuredContent).toMatchObject({
      status: 'waiting',
      stage: 'permission',
      owner: { handle: 'olive', display_name: 'Olive Owner' },
      continuation,
    });
  });

  test('a write waiting for the owner to confirm is at the action review', () => {
    const result = fromEmbassy({
      structuredContent: { status: 'pending_review', request_id: 'r1', review_id: 'w1', owner },
    });
    expect(result.structuredContent).toMatchObject({ stage: 'action_review', execution_id: 'w1' });
  });

  test('refusals the card explains become statuses; others stay errors', () => {
    expect(
      fromEmbassy({ isError: true, structuredContent: { error: 'not_connected' } }),
    ).toMatchObject({ isError: false, structuredContent: { status: 'connection_unavailable' } });
    expect(
      fromEmbassy({ isError: true, structuredContent: { error: 'reconnect_required' } }),
    ).toMatchObject({ structuredContent: { code: 'reauth_required' } });
    const other = { isError: true, structuredContent: { error: 'invalid_input' } };
    expect(fromEmbassy(other)).toBe(other);
  });

  test('an email read: records with the sender, date and body when it came with the page', () => {
    const message = {
      id: 'm1',
      threadId: 't1',
      from: 'pat@example.com',
      fromName: 'Pat',
      to: ['olive@example.com'],
      cc: [],
      subject: 'Lunch',
      date: '2026-10-18T09:00:00Z',
      snippet: 'Shall we',
      body: 'Shall we meet at noon?',
      bodyTruncated: false,
      attachments: [{ filename: 'menu.pdf', mimeType: 'application/pdf', size: 1200 }],
      link: 'https://mail.google.com/mail/#all/m1',
    };
    const result = fromEmbassy({
      structuredContent: {
        messages: [message, { ...message, id: 'm2', fromName: null, body: null }],
        nextCursor: 'next',
        status: 'succeeded',
        owner,
      },
    });
    expect(result.structuredContent).toMatchObject({
      status: 'succeeded',
      view: { kind: 'email.search' },
      data: {
        next_cursor: 'next',
        records: [
          {
            id: 'm1',
            from: 'Pat <pat@example.com>',
            subject: 'Lunch',
            received_at: '2026-10-18T09:00:00Z',
            body_text: 'Shall we meet at noon?',
            attachments: [
              { filename: 'menu.pdf', media_type: 'application/pdf', size_bytes: 1200 },
            ],
          },
          { id: 'm2', from: 'pat@example.com' },
        ],
      },
    });
    // A body not sent with this page is not an empty body.
    const [, later] = (result.structuredContent as { data: { records: object[] } }).data.records;
    expect(later).not.toHaveProperty('body_text');
  });

  test('a document search keeps its records', () => {
    const doc = {
      id: 'd1',
      title: 'Plan',
      url: 'https://docs.google.com/document/d/d1/edit',
      modified_at: '2026-10-18T09:00:00Z',
      body_text: '# Plan',
    };
    const result = fromEmbassy({
      structuredContent: { documents: [doc], nextCursor: null, status: 'succeeded', owner },
    });
    expect(result.structuredContent).toMatchObject({
      view: { kind: 'documents.search' },
      data: { records: [doc], next_cursor: null },
    });
  });

  test("a result already in the card's shape passes through", () => {
    const shaped = { structuredContent: { status: 'succeeded', data: { records: [] }, view: {} } };
    expect(fromEmbassy(shaped)).toBe(shaped);
  });
});
