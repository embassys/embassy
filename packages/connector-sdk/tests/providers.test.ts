import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  ConnectorRegistry,
  defineCalendar,
  defineConnector,
  defineConnectorPlugin,
  defineDocs,
  defineEmail,
  defineTasks,
  eventIdOn,
  eventIdParts,
  mergedPage,
  MAX_BODY_CHARS,
  oauth2Auth,
  type CalendarEvent,
  type Capability,
  type DocumentRecord,
  type EmailMessage,
  type TaskRecord,
} from '../src/index.ts';
import { testContext } from '../src/testing.ts';

const context = testContext({ settings: {}, now: new Date('2026-10-01T00:00:00Z') });

const auth = oauth2Auth<object>({
  authorizeUrl: 'https://mail.example/authorize',
  tokenUrl: 'https://mail.example/token',
  client: () => ({ id: 'id', secret: 'secret' }),
  scopes: () => [],
  identify: async () => ({ subject: 's', label: 'l' }),
});

function message(id: string, from: string, overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id,
    from,
    subject: 'Hello',
    received_at: '2026-09-30T10:00:00.000Z',
    to: ['owner@example.com'],
    cc: [],
    snippet: 'Hi',
    body_text: `Body of ${id}`,
    body_html: '<p>never passed on</p>',
    attachments: [],
    ...overrides,
  };
}

function find(capabilities: Capability<object, z.ZodObject, z.ZodObject>[], id: string) {
  const found = capabilities.find((c) => c.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
}

describe('defineEmail', () => {
  const inbox: Record<string, EmailMessage> = {
    m1: message('m1', 'ann@example.com', {
      attachments: [{ filename: 'a.pdf', media_type: 'application/pdf', size_bytes: 3 }],
    }),
    m2: message('m2', 'eve@evil.example'),
    m3: message('m3', 'ann@example.com', { body_text: 'x'.repeat(MAX_BODY_CHARS + 10) }),
  };
  const asked: { id: string; body: boolean }[] = [];
  let bytes = new Uint8Array([1, 2, 3]);
  const mail = defineEmail<object>({
    // The provider finds more than asked: the SDK still drops what the search rules out.
    search: async () => ({ ids: ['m1', 'm2', 'm3'], next: null }),
    async get(_context, id, { body }) {
      asked.push({ id, body });
      const found = inbox[id];
      return found ? { ...found, body_text: body ? found.body_text : null } : null;
    },
    attachment: async (_context, id, index) => {
      const found = inbox[id];
      if (!found) return null;
      return { message: found, content: found.attachments[index] ? async () => bytes : null };
    },
  });
  const read = find(mail, 'email.search');

  test('serves read_email only, when the provider does not send', () => {
    expect(mail.map((c) => c.toolName)).toEqual(['read_email']);
  });

  test('releases only what the search matches, bodies cut and never HTML', async () => {
    const input = read.input.parse({ query_search: 'from:ann@example.com' });
    const out = (await read.run(context, input)) as { messages: EmailMessage[] };
    expect(out.messages.map((m) => m.id)).toEqual(['m1', 'm3']);
    expect(out.messages.every((m) => m.body_html === null)).toBe(true);
    expect(out.messages[1]!.body_text).toHaveLength(MAX_BODY_CHARS);
  });

  test('asks bodies only for the first messages of a page', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `n${i}`);
    for (const id of ids) inbox[id] = message(id, 'ann@example.com');
    asked.length = 0;
    const many = defineEmail<object>({
      search: async () => ({ ids, next: null }),
      get: async (_context, id, { body }) => {
        asked.push({ id, body });
        return { ...inbox[id]!, body_text: body ? 'text' : 'leaked' };
      },
    });
    const out = (await find(many, 'email.search').run(
      context,
      read.input.parse({ query_search: 'hello' }),
    )) as { messages: EmailMessage[] };
    expect(asked.filter((a) => a.body)).toHaveLength(5);
    // A body the provider returns when not asked for is not released.
    expect(out.messages.slice(5).map((m) => m.body_text)).toEqual([null, null]);
  });

  test('refuses a page token that repeats', async () => {
    const looping = defineEmail<object>({
      search: async () => ({ ids: [], next: 'p2' }),
      get: async () => null,
    });
    await expect(
      find(looping, 'email.search').run(
        context,
        read.input.parse({ query_search: 'hello', cursor: 'p2' }),
      ),
    ).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  test('opens and downloads only what still matches, at the size listed', async () => {
    const input = read.input.parse({ query_search: 'from:ann@example.com' });
    await expect(read.keep!.details!.open(context, input, 'm1')).resolves.toMatchObject({
      id: 'm1',
    });
    await expect(read.keep!.details!.open(context, input, 'm2')).rejects.toMatchObject({
      reason: 'invalid_response',
    });
    const { file } = await read.keep!.files!.read(context, input, 'm1', 0);
    expect(file).toMatchObject({ filename: 'a.pdf', size: 3 });
    expect(await file!.content()).toEqual(bytes);
    bytes = new Uint8Array([1, 2, 3, 4]);
    await expect(file!.content()).rejects.toMatchObject({ reason: 'invalid_response' });
    expect((await read.keep!.files!.read(context, input, 'm1', 1)).file).toBeNull();
  });

  test('a provider whose sizes are at most the file’s takes a smaller file, never a larger one', async () => {
    let content = new Uint8Array([1]);
    const listed = message('m1', 'ann@example.com', {
      attachments: [{ filename: 'a.txt', media_type: 'text/plain', size_bytes: 3 }],
    });
    const atMost = find(
      defineEmail<object>({
        attachmentSizes: 'at_most',
        search: async () => ({ ids: ['m1'], next: null }),
        get: async () => listed,
        attachment: async () => ({ message: listed, content: async () => content }),
      }),
      'email.search',
    );
    const input = atMost.input.parse({ query_search: 'from:ann@example.com' });
    const { file } = await atMost.keep!.files!.read(context, input, 'm1', 0);
    expect(await file!.content()).toEqual(new Uint8Array([1]));
    content = new Uint8Array([1, 2, 3, 4]);
    await expect(file!.content()).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  test('serves send_email when the provider sends', async () => {
    const sending = defineEmail<object>({
      search: async () => ({ ids: [], next: null }),
      get: async () => null,
      send: async (_context, sent) => ({ id: `sent-to-${sent.to}` }),
    });
    const send = find(sending, 'email.send');
    expect(
      await send.run(context, send.input.parse({ to: 'a@b.example', subject: 's', body: 'b' })),
    ).toEqual({ message_id: 'sent-to-a@b.example', status: 'sent' });
  });
});

describe('defineCalendar', () => {
  const event: CalendarEvent = {
    id: 'e1',
    title: 'Dentist',
    time: {
      kind: 'timed',
      start: '2026-10-02T09:00:00.000Z',
      end: '2026-10-02T10:00:00.000Z',
      timezone: 'UTC',
    },
    status: 'confirmed',
    description: 'Secret',
    location: null,
    attendees: [],
    meeting_url: null,
  };

  test('busy times never carry more than when and whether', async () => {
    const calendar = defineCalendar<object>({
      list: async () => ({ events: [event], next: null }),
    });
    const read = find(calendar, 'calendar.events');
    const out = await read.run(context, read.input.parse({ show_titles: false }));
    expect(out).toEqual({
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-31T00:00:00.000Z',
      events: [{ id: 'e1', time: event.time, status: 'confirmed' }],
      next_cursor: null,
    });
    // Without get, a read is not kept; without create, no write_calendar.
    expect(read.keep).toBeUndefined();
    expect(calendar).toHaveLength(1);
  });

  test('a follow reads each event again by ID, leaving out one gone or another', async () => {
    const calendar = defineCalendar<object>({
      list: async () => ({ events: [event], next: null }),
      get: async (_context, id) => (id === 'e1' ? event : id === 'e2' ? { ...event } : null),
      create: async (_context, input) => ({ ...event, id: 'new', title: input.title }),
    });
    const read = find(calendar, 'calendar.events');
    const input = read.input.parse({ show_titles: true });
    const again = (await read.keep!.recall(context, input, {
      ids: ['e1', 'e2', 'e3'],
      full: [],
    })) as { events: CalendarEvent[] };
    expect(again.events.map((e) => e.id)).toEqual(['e1']);

    const write = find(calendar, 'calendar.write');
    await expect(
      write.run(
        context,
        write.input.parse({ from: '2026-10-02T10:00:00Z', to: '2026-10-02T09:00:00Z' }),
      ),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
    expect(
      await write.run(
        context,
        write.input.parse({ from: '2026-10-02T09:00:00Z', to: '2026-10-02T10:00:00Z' }),
      ),
    ).toMatchObject({ status: 'created', event_id: 'new', event: { title: 'Busy' } });
  });
});

describe('defineDocs', () => {
  const doc = (id: string, text: string | null = null): DocumentRecord => ({
    id,
    title: `Doc ${id}`,
    url: `https://docs.example/${id}`,
    modified_at: '2026-09-30T10:00:00.000Z',
    body_text: text,
  });
  const docs = defineDocs<object>({
    link: (id) => `https://docs.example/${id}`,
    search: async () => ({ documents: [doc('d1')], next: null }),
    get: async (_context, id, { text }) =>
      id.startsWith('d') ? doc(id, text ? '# Hi' : null) : null,
    append: async () => undefined,
  });
  const read = find(docs, 'docs.search');
  const write = find(docs, 'docs.write');

  test('opens only a document the approved search finds', async () => {
    expect(
      await read.run(context, read.input.parse({ query_search: 'hi', document: 'd1' })),
    ).toEqual({ documents: [doc('d1', '# Hi')], next_cursor: null });
    expect(
      await read.run(context, read.input.parse({ query_search: 'hi', document: 'd2' })),
    ).toEqual({ documents: [], next_cursor: null });
  });

  test("refuses an action the provider does not offer, and previews the provider's link", async () => {
    await expect(
      write.run(context, write.input.parse({ action: 'create', title: 'New' })),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
    expect(
      await write.run(
        context,
        write.input.parse({ action: 'append', document: 'd1', content: 'more' }),
      ),
    ).toEqual({ document_id: 'd1', url: 'https://docs.example/d1', status: 'edited' });
    expect(
      write.approval.preview!({ action: 'append', document: 'd1', content: 'more' }),
    ).toContainEqual({ label: 'Document', value: 'https://docs.example/d1' });
  });

  test('a provider that writes nothing serves read_doc only', () => {
    expect(
      defineDocs<object>({
        link: (id) => id,
        search: async () => ({ documents: [], next: null }),
        get: async () => null,
      }).map((c) => c.id),
    ).toEqual(['docs.search']);
  });
});

describe('defineTasks', () => {
  const task = (id: string, project: string | null, due: string | null): TaskRecord => ({
    id,
    title: `Task ${id}`,
    description: null,
    project,
    due,
    due_text: null,
    priority: 4,
    labels: [],
    url: `https://tasks.example/${id}`,
    created_at: null,
  });
  const all = [
    task('t1', 'Groceries', '2026-10-02'),
    task('t2', 'Work', '2026-10-01T09:00:00Z'),
    task('t3', 'groceries', null),
  ];
  const tasks = defineTasks<object>({
    // Answers with every task, whatever was asked: the SDK keeps to the query.
    list: async () => ({ tasks: all, next: null }),
    get: async (_context, id) => all.find((t) => t.id === id) ?? null,
    create: async (_context, input) => task('new', input.project ?? 'Inbox', null),
  });
  const read = find(tasks, 'tasks.list');
  const write = find(tasks, 'tasks.create');

  test('releases only the approved project’s tasks, in any case, due by the date', async () => {
    const ids = async (input: object) =>
      ((await read.run(context, read.input.parse(input))) as { tasks: TaskRecord[] }).tasks.map(
        (t) => t.id,
      );
    expect(await ids({ project: 'GROCERIES' })).toEqual(['t1', 't3']);
    expect(await ids({ due_by: '2026-10-01' })).toEqual(['t2']);
    expect(await ids({ project: 'groceries', due_by: '2026-10-02' })).toEqual(['t1']);
  });

  test('a kept read follows only tasks still in the project', async () => {
    const out = await read.keep!.recall(
      context,
      { project: 'Work' },
      {
        ids: ['t1', 't2', 'gone'],
        full: [],
      },
    );
    expect((out as { tasks: TaskRecord[] }).tasks.map((t) => t.id)).toEqual(['t2']);
  });

  test('adds a task, and a provider that adds none serves read_tasks only', async () => {
    expect(await write.run(context, write.input.parse({ title: 'Eggs' }))).toMatchObject({
      status: 'created',
      task_id: 'new',
    });
    expect(
      defineTasks<object>({ list: async () => ({ tasks: [], next: null }) }).map((c) => c.id),
    ).toEqual(['tasks.list']);
  });

  test('changes a task by its id, naming what it did, with the provider’s link in the preview', async () => {
    const changed: unknown[] = [];
    const [, update] = defineTasks<object>({
      list: async () => ({ tasks: [], next: null }),
      update: async (_context, id, change) => {
        changed.push([id, change]);
        return { task: task(id, 'Work', null), completed: change.completed ?? false };
      },
      link: (id) => `https://tasks.example/${id}`,
    });
    expect(update!.id).toBe('tasks.update');
    expect(update!.toolName).toBe('update_task');
    const out = (input: object) => update!.run(context, update!.input.parse(input));
    expect(await out({ task_id: 't1', completed: true })).toMatchObject({
      status: 'completed',
      task_id: 't1',
      completed: true,
    });
    expect(await out({ task_id: 't1', completed: false })).toMatchObject({ status: 'reopened' });
    expect(await out({ task_id: 't1', title: 'New' })).toMatchObject({ status: 'updated' });
    expect(changed[0]).toEqual(['t1', { completed: true }]);
    expect(update!.approval.preview!({ task_id: 't1', completed: true })).toEqual([
      { label: 'Action', value: 'Mark complete' },
      { label: 'Task', value: 'https://tasks.example/t1' },
    ]);
  });

  test('refuses a provider’s answer about another task', async () => {
    const [, update] = defineTasks<object>({
      list: async () => ({ tasks: [], next: null }),
      update: async () => ({ task: task('t2', null, null), completed: false }),
    });
    await expect(
      update!.run(context, update!.input.parse({ task_id: 't1', title: 'New' })),
    ).rejects.toMatchObject({ reason: 'upstream_error' });
  });
});

describe('a connector built on them', () => {
  const mailConnector = (id: string) =>
    defineConnector({
      id,
      displayName: id,
      kinds: ['email'],
      settings: z.object({}),
      auth,
      capabilities: [
        ...defineEmail<object>({
          search: async () => ({ ids: [], next: null }),
          get: async () => null,
        }),
      ],
    });

  test("registers beside another provider of the same contracts, with the client API's names", () => {
    const registry = new ConnectorRegistry();
    registry.add(mailConnector('acme'), {});
    registry.add(mailConnector('other'), {});
    const plugin = defineConnectorPlugin({ connector: mailConnector('acme') });
    expect(plugin.clientContract?.capabilities?.['email.search']?.template).toEqual({
      ref: 'email.query@1',
      name: 'Read email matching a search',
    });
  });
});

describe('mergedPage (D242)', () => {
  const event = (id: string, start: string): CalendarEvent => ({
    id,
    title: id,
    time:
      start.length === 10
        ? { kind: 'all_day', start_date: start, end_date: start, timezone: 'UTC' }
        : { kind: 'timed', start, end: start, timezone: 'UTC' },
    status: 'confirmed',
    description: null,
    location: null,
    attendees: [],
    meeting_url: null,
  });
  /** Calendars of events, paged `size` at a time with numeric tokens. */
  const pages =
    (calendars: Record<string, CalendarEvent[]>, size: number) =>
    async (id: string, token: string | undefined) => {
      const start = Number(token ?? 0);
      const all = calendars[id]!;
      return {
        events: all.slice(start, start + size),
        next: start + size < all.length ? String(start + size) : null,
      };
    };

  test('one calendar passes its own pages and tokens through', async () => {
    const page = pages({ a: [event('a1', '2026-10-18T09:00:00.000Z')] }, 5);
    expect(
      await mergedPage({
        calendars: ['a'],
        pageSize: 5,
        cursor: 'x7',
        page: async (id, token) => ({ ...(await page(id, undefined)), next: token ?? null }),
      }),
    ).toEqual({
      events: [event('a1', '2026-10-18T09:00:00.000Z')],
      next: 'x7',
    });
  });

  test('merges by start, an all-day event at the start of its day, earlier calendars first on a tie', async () => {
    const page = pages(
      {
        a: [event('a1', '2026-10-18T09:00:00.000Z'), event('a2', '2026-10-19T00:00:00.000Z')],
        b: [event('b1', '2026-10-18'), event('b2', '2026-10-19')],
      },
      1,
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const got = await mergedPage({ calendars: ['a', 'b'], pageSize: 3, cursor, page });
      seen.push(...got.events.map((e) => e.id));
      cursor = got.next ?? undefined;
    } while (cursor);
    expect(seen).toEqual(['b1', 'a1', 'a2', 'b2']);
  });

  test('refuses a cursor it did not give', async () => {
    const page = pages({ a: [], b: [] }, 1);
    for (const cursor of ['m1.', 'm1.e30', 'm1.%%%'])
      await expect(
        mergedPage({ calendars: ['a', 'b'], pageSize: 3, cursor, page }),
      ).rejects.toMatchObject({
        reason: 'invalid_input',
      });
  });

  test('an event ID names its calendar unless it is on the main one', () => {
    expect(eventIdOn('e1', null)).toBe('e1');
    expect(eventIdOn('e1', 'team@group.calendar.google.com')).toBe(
      'e1@team@group.calendar.google.com',
    );
    expect(eventIdParts('e1@team@group.calendar.google.com')).toEqual({
      id: 'e1',
      calendar: 'team@group.calendar.google.com',
    });
    expect(eventIdParts('e1')).toEqual({ id: 'e1', calendar: null });
  });
});
