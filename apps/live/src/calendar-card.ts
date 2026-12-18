import assert from 'node:assert/strict';

export interface CalendarCardRecord {
  title?: string | null | undefined;
}

/**
 * Verifies that a rendered Calendar MCP App card reflects the events returned by
 * `read_calendar`. Subscribed calendars (such as national holidays) can add
 * events in the read window on or before the first seeded day, so we assert the
 * actual returned event count (`>= seededCount`) and that at least one returned
 * event title renders on the initial day shown by the card.
 */
export function assertCalendarCardText(
  text: string,
  records: readonly CalendarCardRecord[],
  seededCount: number,
): void {
  assert(
    records.length >= seededCount,
    `read_calendar returned ${records.length} events for ${seededCount} seeded`,
  );
  const titles = records
    .map((record) => record.title)
    .filter((title): title is string => typeof title === 'string' && title.length > 0);
  assert(
    titles.some((title) => text.includes(title)),
    `the card does not show any returned event title (${JSON.stringify(titles)})`,
  );
  const expectedCount = records.length === 1 ? '1 event' : `${records.length} events`;
  assert(text.includes(expectedCount), `the card does not count ${expectedCount}`);
}
