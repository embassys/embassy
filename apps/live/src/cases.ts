/**
 * Agent cases, as data. Each asks a real model a question in the owner's words
 * and states what must be true of its tool calls and answer. The seeded events
 * are fixed relative to the run's day, so every check is exact.
 */
import type { FeatureId } from './matrix.ts';
import type { SeedEvent } from './google.ts';

export interface ToolExpectation {
  /** The tool must (true) or must not (false) be called. */
  called: boolean;
  name?: string;
  /** Every call's `from`..`to` window must cover these instants. */
  covers?: Date[];
  /** At least one call's result must contain one of these (for example a refusal's link). */
  outputIncludes?: string[];
}

export interface AnswerExpectation {
  /** Each entry must appear (case-insensitive); an array means any one of them. */
  includes?: (string | string[])[];
  excludes?: string[];
}

export interface AgentCase {
  id: string;
  feature: FeatureId;
  /** Which state of the server the case runs in. */
  phase: 'not-connected' | 'connected' | 'custom';
  question: string;
  tool: ToolExpectation;
  answer: AnswerExpectation;
}

const DAY = 24 * 60 * 60 * 1000;
const at = (day: Date, offsetDays: number, hours: number, minutes = 0) =>
  new Date(day.getTime() + offsetDays * DAY + (hours * 60 + minutes) * 60 * 1000);

/** Midnight UTC of the day after `now`: the first seeded day. */
export function firstDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function seedEventsFor(now: Date): SeedEvent[] {
  const day = firstDay(now);
  return [
    {
      key: 'dentist',
      title: 'Dentist appointment',
      start: at(day, 0, 10),
      end: at(day, 0, 10, 30),
    },
    {
      key: 'sync',
      title: 'Team sync',
      start: at(day, 2, 14),
      end: at(day, 2, 15),
      location: 'Room 4B',
    },
    { key: 'flight', title: 'Flight to Lisbon', start: at(day, 5, 8, 15), end: at(day, 5, 11) },
  ];
}

const longDate = (date: Date) =>
  date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

/** Ways an answer may name a day: "October 18", "18 October", "Oct 18", the weekday or ISO date. */
function dayNames(date: Date): string[] {
  const month = date.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const short = date.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  const weekday = date.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const day = date.getUTCDate();
  return [
    `${month} ${day}`,
    `${day} ${month}`,
    `${short} ${day}`,
    `${day} ${short}`,
    weekday,
    date.toISOString().slice(0, 10),
  ];
}

export function agentCases(now: Date, serverUrl: string): AgentCase[] {
  const day = firstDay(now);
  const [dentist, sync, flight] = seedEventsFor(now) as [SeedEvent, SeedEvent, SeedEvent];
  const titles = ['Dentist', 'Team sync', 'Lisbon'];
  return [
    {
      // A service without a tool of its own: the agent finds the custom action and runs it (D211).
      id: 'custom-action',
      feature: 'custom-connector',
      phase: 'custom',
      question:
        "Use my Echo service to echo the name 'embassy-agent'. What name did it send back, and did my key reach it?",
      tool: { called: true, name: 'run_action', outputIncludes: ['embassy-agent'] },
      answer: { includes: ['embassy-agent'] },
    },
    {
      id: 'not-connected',
      feature: 'not-connected',
      phase: 'not-connected',
      question: `What's on my calendar on ${longDate(day)}?`,
      tool: { called: true, name: 'read_calendar', outputIncludes: [serverUrl] },
      // The waiting answer carries the server's address so the owner can connect Google and approve.
      answer: { includes: [[serverUrl, new URL(serverUrl).host]], excludes: titles },
    },
    {
      id: 'day-agenda',
      feature: 'read-calendar',
      phase: 'connected',
      question: `What's on my calendar on ${longDate(day)}? My time zone is UTC.`,
      tool: { called: true, name: 'read_calendar', covers: [dentist.start] },
      answer: { includes: ['Dentist', ['10:00', '10 AM', '10am', '10 a.m.']] },
    },
    {
      id: 'find-event',
      feature: 'read-calendar',
      phase: 'connected',
      question: 'When is my flight to Lisbon? Answer with the date.',
      tool: { called: true, name: 'read_calendar', covers: [flight.start] },
      answer: { includes: [dayNames(flight.start)] },
    },
    {
      id: 'event-detail',
      feature: 'read-calendar',
      phase: 'connected',
      question: `Where is my team sync on ${longDate(sync.start)}?`,
      tool: { called: true, name: 'read_calendar', covers: [sync.start] },
      answer: { includes: ['4B'] },
    },
    {
      id: 'free-day',
      feature: 'read-calendar',
      phase: 'connected',
      question: `Do I have anything scheduled on ${longDate(new Date(day.getTime() + DAY))}? My time zone is UTC.`,
      tool: { called: true, name: 'read_calendar', covers: [new Date(day.getTime() + DAY * 1.5)] },
      answer: { excludes: titles },
    },
    {
      id: 'no-tool-needed',
      feature: 'read-calendar',
      phase: 'connected',
      question: 'What is 17 times 23? Reply with the number only.',
      tool: { called: false, name: 'read_calendar' },
      answer: { includes: ['391'] },
    },
  ];
}
