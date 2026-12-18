import { describe, expect, test } from 'vite-plus/test';
import { assertCalendarCardText } from '../src/calendar-card.ts';

describe('assertCalendarCardText', () => {
  test('accepts exact seeded event count', () => {
    const records = [
      { title: 'Dentist appointment' },
      { title: 'Team sync' },
      { title: 'Flight to Lisbon' },
    ];
    expect(() =>
      assertCalendarCardText('owner shared 3 events\nDentist appointment', records, 3),
    ).not.toThrow();
  });

  test('accepts additional subscribed calendar events such as national holidays', () => {
    const records = [
      { title: 'Christmas Eve' },
      { title: 'Dentist appointment' },
      { title: 'Team sync' },
      { title: 'Christmas Day' },
      { title: 'Boxing Day' },
      { title: 'Flight to Lisbon' },
    ];
    // Card starts on the first day with events (which may be a holiday before the first seeded event).
    expect(() =>
      assertCalendarCardText('owner shared 6 events\nChristmas Eve', records, 3),
    ).not.toThrow();
  });

  test('rejects wrong event count or missing titles', () => {
    const records = [
      { title: 'Dentist appointment' },
      { title: 'Team sync' },
      { title: 'Flight to Lisbon' },
      { title: 'Christmas Day' },
    ];
    expect(() =>
      assertCalendarCardText('owner shared 3 events\nDentist appointment', records, 3),
    ).toThrow(/does not count 4 events/);
    expect(() => assertCalendarCardText('owner shared 4 events\nEmpty', records, 3)).toThrow(
      /does not show any returned event title/,
    );
    expect(() =>
      assertCalendarCardText('owner shared 2 events\nDentist appointment', records.slice(0, 2), 3),
    ).toThrow(/returned 2 events for 3 seeded/);
  });
});
