/** The time a connection's searches keep to (D249), and the reads that keep to it. */
import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  calendarWindow,
  clampRange,
  defineCalendar,
  defineDocs,
  defineEmail,
  defineTasks,
  docsWindow,
  emailWindow,
  isWindowEnd,
  outsideWindow,
  parseSearch,
  searchBounds,
  searchWindow,
  searchWithin,
  tasksWindow,
  windowBackwards,
  windowDays,
  type CalendarEvent,
  type Capability,
  type DocumentRecord,
  type EmailMessage,
  type SearchNode,
  type TaskRecord,
  type WindowDays,
} from '../src/index.ts';
import { testContext } from '../src/testing.ts';

const NOW = new Date('2026-11-20T15:00:00Z');
const at = (iso: string) => new Date(iso);
const kept = (window: WindowDays | null) => testContext({ settings: {}, now: NOW, window });

function find(capabilities: Capability<object, z.ZodObject, z.ZodObject>[], id: string) {
  const found = capabilities.find((c) => c.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
}

describe('a window', () => {
  test('ends are days, periods from today or open', () => {
    for (const end of ['2026-01-01', '-P6M', 'P1Y', '-P2W', 'P0D', '-P30D'])
      expect(isWindowEnd(end)).toBe(true);
    for (const end of ['2026-02-30', '6 months', 'P6', '-PM', 'P12345D', '2026-1-1', ''])
      expect(isWindowEnd(end)).toBe(false);
    expect(searchWindow.safeParse({ from: '-P6M', to: null }).success).toBe(true);
    expect(searchWindow.safeParse({ from: 'yesterday', to: null }).success).toBe(false);
    expect(searchWindow.safeParse({ from: null, to: null, extra: 1 }).success).toBe(false);
  });

  test('resolves against today, a short month ending on its last day', () => {
    expect(windowDays({ from: '-P6M', to: null }, NOW)).toEqual({ from: '2026-05-20', to: null });
    expect(windowDays({ from: '-P2W', to: 'P1Y' }, NOW)).toEqual({
      from: '2026-11-06',
      to: '2027-11-20',
    });
    expect(windowDays({ from: '-P1M', to: 'P0D' }, at('2026-03-31T08:00:00Z'))).toEqual({
      from: '2026-02-28',
      to: '2026-03-31',
    });
    expect(windowDays({ from: '2026-01-01', to: '2026-06-30' }, NOW)).toEqual({
      from: '2026-01-01',
      to: '2026-06-30',
    });
    expect(windowBackwards({ from: '2026-12-01', to: 'P0D' }, NOW)).toBe(true);
    expect(windowBackwards({ from: '-P1M', to: 'P0D' }, NOW)).toBe(false);
  });

  test('a time a call names is outside it when an end it names is', () => {
    const days = { from: '2026-05-20', to: '2026-11-20' };
    const inside = { from: at('2026-06-01T00:00:00Z'), to: at('2026-07-01T00:00:00Z') };
    expect(outsideWindow(inside, days)).toBe(false);
    expect(outsideWindow({ from: at('2026-05-20T00:00:00Z'), to: null }, days)).toBe(false);
    expect(outsideWindow({ from: at('2026-05-19T23:59:00Z'), to: null }, days)).toBe(true);
    expect(outsideWindow({ from: null, to: at('2026-11-21T00:00:00Z') }, days)).toBe(false);
    expect(outsideWindow({ from: null, to: at('2026-11-21T00:00:01Z') }, days)).toBe(true);
    // An end left open keeps to the window; a range wholly before it is outside.
    expect(outsideWindow({ from: null, to: at('2026-08-01T00:00:00Z') }, days)).toBe(false);
    expect(outsideWindow({ from: null, to: at('2026-01-01T00:00:00Z') }, days)).toBe(true);
    expect(outsideWindow({ from: at('2027-01-01T00:00:00Z'), to: null }, days)).toBe(true);
    expect(outsideWindow(inside, { from: null, to: null })).toBe(false);
  });

  test('a range keeps the part inside it, or none', () => {
    const days = { from: '2026-11-01', to: '2026-11-30' };
    expect(
      clampRange({ from: at('2026-10-20T00:00:00Z'), to: at('2026-11-10T00:00:00Z') }, days),
    ).toEqual({ from: at('2026-11-01T00:00:00Z'), to: at('2026-11-10T00:00:00Z') });
    expect(
      clampRange({ from: at('2026-11-25T00:00:00Z'), to: at('2026-12-20T00:00:00Z') }, days),
    ).toEqual({ from: at('2026-11-25T00:00:00Z'), to: at('2026-12-01T00:00:00Z') });
    expect(
      clampRange({ from: at('2026-12-02T00:00:00Z'), to: at('2026-12-20T00:00:00Z') }, days),
    ).toBeNull();
    const range = { from: at('2026-01-01T00:00:00Z'), to: at('2026-02-01T00:00:00Z') };
    expect(clampRange(range, null)).toEqual(range);
  });
});

describe('the time an email search names', () => {
  const bounds = (q: string) => searchBounds(parseSearch(q));

  test('its date ranges, all of which a message must match', () => {
    expect(bounds('invoice')).toBeNull();
    expect(bounds('invoice AND date:[2026-01-01 TO 2026-01-31]')).toEqual({
      from: at('2026-01-01T00:00:00Z'),
      to: at('2026-02-01T00:00:00Z'),
    });
    expect(bounds('date:{2026-01-01 TO 2026-01-31}')).toEqual({
      from: at('2026-01-02T00:00:00Z'),
      to: at('2026-01-31T00:00:00Z'),
    });
    expect(bounds('date:[* TO 2026-01-31] AND date:[2025-06-01 TO *]')).toEqual({
      from: at('2025-06-01T00:00:00Z'),
      to: at('2026-02-01T00:00:00Z'),
    });
    expect(bounds('date:2026-03-04')).toEqual({
      from: at('2026-03-04T00:00:00Z'),
      to: at('2026-03-05T00:00:00Z'),
    });
    // Alternatives that are all ranges span them; a word beside one names no time.
    expect(bounds('date:[2026-01-01 TO 2026-01-31] OR date:[2026-03-01 TO 2026-03-31]')).toEqual({
      from: at('2026-01-01T00:00:00Z'),
      to: at('2026-04-01T00:00:00Z'),
    });
    expect(bounds('invoice OR date:[2026-01-01 TO 2026-01-31]')).toBeNull();
    expect(bounds('invoice AND NOT date:[2026-01-01 TO 2026-01-31]')).toBeNull();
  });

  test('each contract reads the time its own inputs name', () => {
    expect(emailWindow.bounds({ query_search: 'rep AND date:[2025-01-01 TO *]' })).toEqual({
      from: at('2025-01-01T00:00:00Z'),
      to: null,
    });
    expect(emailWindow.bounds({ query_search: 'not a (search' })).toBeNull();
    expect(calendarWindow.bounds({ show_titles: true })).toBeNull();
    expect(calendarWindow.bounds({ from: '2026-01-01T09:00:00Z', show_titles: true })).toEqual({
      from: at('2026-01-01T09:00:00Z'),
      to: null,
    });
    expect(docsWindow.bounds({ query_search: 'budget', modified_to: '2025-12-31' })).toEqual({
      from: null,
      to: at('2026-01-01T00:00:00Z'),
    });
    expect(tasksWindow.bounds({ created_from: '2026-02-01' })).toEqual({
      from: at('2026-02-01T00:00:00Z'),
      to: null,
    });
    expect(tasksWindow.bounds({ project: 'Work' })).toBeNull();
  });

  test('kept to a window, it is the search and the window both', () => {
    const node = parseSearch('rep OR report');
    expect(searchWithin(node, null)).toBe(node);
    expect(searchWithin(node, { from: '2026-05-20', to: null })).toEqual({
      type: 'and',
      children: [
        node,
        { type: 'range', start: '2026-05-20', end: null, startInclusive: true, endInclusive: true },
      ],
    });
  });
});

describe('reads kept to a window', () => {
  const days = { from: '2026-05-20', to: null };

  test('email: the provider is asked inside it, and a message from before is not released', async () => {
    const asked: SearchNode[] = [];
    const message = (id: string, received: string): EmailMessage => ({
      id,
      from: 'kai@example.com',
      subject: 'Report',
      received_at: received,
      to: [],
      cc: [],
      snippet: '',
      body_text: null,
      body_html: null,
      attachments: [],
    });
    const inbox = {
      new: message('new', '2026-11-01T10:00:00Z'),
      old: message('old', '2026-01-10T10:00:00Z'),
    };
    const read = find(
      defineEmail<object>({
        search: async (_context, { search }) => {
          asked.push(search);
          return { ids: ['new', 'old'], next: null };
        },
        get: async (_context, id) => inbox[id as keyof typeof inbox] ?? null,
      }),
      'email.search',
    );
    const out = (await read.run(kept(days), read.input.parse({ query_search: 'report' }))) as {
      messages: EmailMessage[];
    };
    expect(out.messages.map((m) => m.id)).toEqual(['new']);
    expect(asked[0]).toEqual(searchWithin(parseSearch('report'), days));
    // Without a window, as before.
    const all = (await read.run(kept(null), read.input.parse({ query_search: 'report' }))) as {
      messages: EmailMessage[];
    };
    expect(all.messages.map((m) => m.id)).toEqual(['new', 'old']);
  });

  test('calendar: the range is cut to it, and none of it inside asks nothing', async () => {
    const asked: { from: Date; to: Date }[] = [];
    const event: CalendarEvent = {
      id: 'e1',
      title: 'Dentist',
      time: {
        kind: 'timed',
        start: '2026-11-21T09:00:00.000Z',
        end: '2026-11-21T10:00:00.000Z',
        timezone: 'UTC',
      },
      status: 'confirmed',
      description: null,
      location: null,
      attendees: [],
      meeting_url: null,
    };
    const read = find(
      defineCalendar<object>({
        list: async (_context, query) => {
          asked.push({ from: query.from, to: query.to });
          return { events: [event], next: null };
        },
      }),
      'calendar.events',
    );
    const week = { from: '2026-11-01', to: '2026-11-27' };
    const out = await read.run(kept(week), read.input.parse({ show_titles: true }));
    expect(asked[0]).toEqual({ from: NOW, to: at('2026-11-28T00:00:00Z') });
    expect(out).toMatchObject({ from: NOW.toISOString(), to: '2026-11-28T00:00:00.000Z' });
    const later = await read.run(
      kept(week),
      read.input.parse({ from: '2026-12-01T00:00:00Z', show_titles: true }),
    );
    expect(later).toEqual({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-31T00:00:00.000Z',
      events: [],
      next_cursor: null,
    });
    expect(asked).toHaveLength(1);
  });

  test('documents: asked by when they changed, and one changed before it neither listed nor opened', async () => {
    const asked: object[] = [];
    const doc = (id: string, modified: string): DocumentRecord => ({
      id,
      title: id,
      url: `https://docs.example/${id}`,
      modified_at: modified,
      body_text: null,
    });
    const found = [doc('new', '2026-11-01T10:00:00Z'), doc('old', '2025-12-01T10:00:00Z')];
    const read = find(
      defineDocs<object>({
        link: (id) => id,
        search: async (_context, { pageSize: _p, cursor: _c, ...query }) => {
          asked.push(query);
          return { documents: found, next: null };
        },
        get: async (_context, id) => found.find((d) => d.id === id) ?? null,
      }),
      'docs.search',
    );
    const ids = async (input: object, window: WindowDays | null = days) =>
      (
        (await read.run(kept(window), read.input.parse(input))) as { documents: DocumentRecord[] }
      ).documents.map((d) => d.id);
    expect(await ids({ query_search: 'budget' })).toEqual(['new']);
    expect(asked.at(-1)).toEqual({ query: 'budget', modifiedFrom: '2026-05-20' });
    expect(await ids({ query_search: 'budget', document: 'old' })).toEqual([]);
    expect(await ids({ query_search: 'budget', document: 'new' })).toEqual(['new']);
    // The days a search names are kept inside the window; none inside asks nothing.
    expect(await ids({ query_search: 'budget', modified_from: '2026-10-01' })).toEqual(['new']);
    expect(asked.at(-1)).toEqual({ query: 'budget', modifiedFrom: '2026-10-01' });
    const before = asked.length;
    expect(await ids({ query_search: 'budget', modified_to: '2026-01-01' })).toEqual([]);
    expect(asked).toHaveLength(before);
    // With no window, the days it names alone.
    expect(await ids({ query_search: 'budget', modified_to: '2026-01-01' }, null)).toEqual(['old']);
  });

  test('tasks: those added inside it', async () => {
    const task = (id: string, created: string | null): TaskRecord => ({
      id,
      title: id,
      description: null,
      project: 'Work',
      due: null,
      due_text: null,
      priority: 4,
      labels: [],
      url: `https://tasks.example/${id}`,
      created_at: created,
    });
    const all = [
      task('new', '2026-11-01T10:00:00Z'),
      task('old', '2025-11-01T10:00:00Z'),
      task('unknown', null),
    ];
    const asked: object[] = [];
    const read = find(
      defineTasks<object>({
        list: async (_context, { pageSize: _p, cursor: _c, ...query }) => {
          asked.push(query);
          return { tasks: all, next: null };
        },
      }),
      'tasks.list',
    );
    const ids = async (input: object, window: WindowDays | null = days) =>
      (
        (await read.run(kept(window), read.input.parse(input))) as { tasks: TaskRecord[] }
      ).tasks.map((t) => t.id);
    expect(await ids({})).toEqual(['new']);
    expect(asked.at(-1)).toMatchObject({ createdFrom: '2026-05-20' });
    expect(await ids({}, null)).toEqual(['new', 'old', 'unknown']);
    expect(await ids({ created_to: '2025-12-31' }, null)).toEqual(['old']);
    expect(await ids({ created_to: '2025-12-31' })).toEqual([]);
  });
});
