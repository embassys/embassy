/**
 * Canonical records. Every connector of a kind returns the same shape, so
 * permissions, cards and assistants never depend on which provider answered.
 */
import * as z from 'zod';

/** When an event is: instants in UTC, or dates, with the event's time zone. */
export const eventTime = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('timed'),
    start: z.string().describe('ISO 8601 instant in UTC'),
    end: z.string().describe('ISO 8601 instant in UTC'),
    timezone: z.string(),
  }),
  z.object({
    kind: z.literal('all_day'),
    start_date: z.string().describe('The first day, YYYY-MM-DD'),
    end_date: z.string().describe('The day after the last, YYYY-MM-DD'),
    timezone: z.string(),
  }),
]);
export type EventTime = z.infer<typeof eventTime>;

/**
 * The calendar an event is on, so a read across several calendars can tell
 * them apart: the ID the provider knows it by (`primary` for an account's main
 * Google calendar), its name, and the colour the owner gave it there as
 * `#rrggbb`, null when the provider gives none. Optional on the record: a
 * connector that cannot say leaves it out, and the client API's apps ignore it.
 */
export const eventCalendar = z.object({
  id: z.string(),
  name: z.string().nullable(),
  // Not refused when malformed, so one odd colour never fails a read: every
  // reader checks it is #rrggbb before using it.
  color: z.string().nullable().describe("The calendar's colour in the provider, #rrggbb"),
});
export type EventCalendar = z.infer<typeof eventCalendar>;

/** An event in the shape the client API and the card read. */
export const calendarEvent = z.object({
  id: z.string(),
  title: z.string().nullable(),
  time: eventTime,
  status: z.enum(['confirmed', 'tentative', 'cancelled']),
  description: z.string().nullable(),
  location: z.string().nullable(),
  /** The attendees' addresses, lowercased and sorted. */
  attendees: z.array(z.string()),
  meeting_url: z.string().nullable(),
  calendar: eventCalendar.optional().describe("Which of the owner's calendars the event is on"),
});
export type CalendarEvent = z.infer<typeof calendarEvent>;

/**
 * A busy time: only `time` and `status`, plus the `id` the kept read reads it
 * again by, which the result never shows (`RecordList.hidden`).
 */
export const busyBlock = calendarEvent.pick({ id: true, time: true, status: true });
export type BusyBlock = z.infer<typeof busyBlock>;

/** An attachment's metadata; its place in the list is its `attachment_index`. */
export const emailAttachment = z.object({
  filename: z.string().nullable(),
  media_type: z.string().nullable(),
  /** Bytes. */
  size_bytes: z.int().min(0).nullable(),
});
export type EmailAttachment = z.infer<typeof emailAttachment>;

/** An email in the contract's shape (`email.search` records). */
export const emailMessage = z.object({
  id: z.string(),
  from: z.string().nullable().describe("The sender's address"),
  subject: z.string().nullable(),
  received_at: z.string().nullable().describe('When it was received, ISO 8601'),
  to: z.array(z.string()).describe('Recipient addresses'),
  cc: z.array(z.string()),
  snippet: z.string().nullable().describe('The start of the message, as the provider shows it'),
  body_text: z
    .string()
    .nullable()
    .describe('The message as plain text; null when not loaded with this page (open the message)'),
  body_html: z.string().nullable().describe('Always null: bodies are given as plain text'),
  attachments: z.array(emailAttachment),
});
export type EmailMessage = z.infer<typeof emailMessage>;

/** A document, with the contract's record fields (`documents.search`). */
export const documentRecord = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string().describe('Where the owner can open the document'),
  modified_at: z.string().describe('When it was last changed, ISO 8601'),
  body_text: z
    .string()
    .nullable()
    .describe("The document's text as Markdown; null in a list (open the document to read it)"),
});
export type DocumentRecord = z.infer<typeof documentRecord>;

/** An open task, with the contract's record fields (`tasks.list`). */
export const taskRecord = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  project: z.string().nullable().describe("The project's name"),
  due: z
    .string()
    .nullable()
    .describe('When it is due: a date (YYYY-MM-DD) or an ISO 8601 date-time; null when undated'),
  due_text: z
    .string()
    .nullable()
    .describe("The due date as the owner wrote it, such as 'every Monday'"),
  priority: z.int().min(1).max(4).describe('1 is the most urgent, 4 the least'),
  labels: z.array(z.string()),
  url: z.string().describe('Where the owner can open the task'),
  created_at: z.string().nullable().describe('When it was added, ISO 8601'),
});
export type TaskRecord = z.infer<typeof taskRecord>;

/**
 * Where the owner's device is, reported once for one ask, in the contract's
 * fields (`location.read`). It has no `id`: a reading is never read again by ID.
 */
export const locationReading = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy_m: z.number().min(0).max(100_000).nullable().describe('Metres'),
  captured_at: z.string().describe('When the device measured it, ISO 8601 in UTC'),
});
export type LocationReading = z.infer<typeof locationReading>;

/**
 * The parts of a record an owner can leave out when approving, by the client
 * API's `returned_fields` names, each with the record fields it covers. A record
 * field no part names (`id`) is always returned.
 */
export type RecordParts = Readonly<Record<string, readonly string[]>>;

/**
 * A kind of data: the canonical record every connector of it returns, so
 * permissions, cards and assistants never depend on which provider answered,
 * and the parts an owner can leave out on approving. Made with `defineKind`.
 */
export interface Kind<Id extends string = string, Shape extends z.ZodObject = z.ZodObject> {
  readonly id: Id;
  /** What the owner's apps call it: `Calendar`. */
  readonly label: string;
  readonly record: Shape;
  readonly parts: RecordParts;
}

/**
 * Declares a kind of data. `parts` defaults to one part per record field
 * besides `id`, named after it; a part may also cover several fields. Every
 * field a part names must be one of the record's.
 */
export function defineKind<const Id extends string, Shape extends z.ZodObject>(kind: {
  id: Id;
  label: string;
  record: Shape;
  parts?: RecordParts;
}): Kind<Id, Shape> {
  if (!/^[a-z][a-z0-9_]*$/.test(kind.id)) throw new Error(`not a kind ID: ${kind.id}`);
  const fields = Object.keys(kind.record.shape);
  const parts =
    kind.parts ??
    Object.fromEntries(fields.filter((f) => f !== 'id').map((f) => [f, [f]] as const));
  for (const [part, covered] of Object.entries(parts))
    for (const field of covered)
      if (!fields.includes(field))
        throw new Error(
          `kind ${kind.id}: part ${part} names ${field}, which its record does not have`,
        );
  return Object.freeze({ id: kind.id, label: kind.label, record: kind.record, parts });
}

export const calendarKind = defineKind({
  id: 'calendar',
  label: 'Calendar',
  record: calendarEvent,
  // Envoy's parts (the client API's `returned_fields`). The calendar's name
  // says about as much as a title, so it is shared with the titles and left
  // out with them: a busy-only read never names a calendar (D238).
  parts: {
    title: ['title', 'calendar'],
    time: ['time'],
    status: ['status'],
    description: ['description'],
    location: ['location'],
    attendees: ['attendees'],
    meeting_url: ['meeting_url'],
  },
});
export const emailKind = defineKind({ id: 'email', label: 'Email', record: emailMessage });
export const documentKind = defineKind({
  id: 'document',
  label: 'Document',
  record: documentRecord,
});
export const locationKind = defineKind({
  id: 'location',
  label: 'Location',
  record: locationReading,
});

export const taskKind = defineKind({ id: 'task', label: 'Task', record: taskRecord });

/** The kinds the SDK defines, which every registry knows; a connector adds its own (`ConnectorDefinition.defines`). */
export const standardKinds = [
  calendarKind,
  emailKind,
  documentKind,
  locationKind,
  taskKind,
] as const;

/** The ID of one of the SDK's own kinds. */
export type StandardKindId = (typeof standardKinds)[number]['id'];

/**
 * A kind of data's ID: one of the SDK's own, or one a connector defines. The
 * registry refuses a connector or capability naming a kind it does not know.
 */
export type KindId = StandardKindId | (string & {});
