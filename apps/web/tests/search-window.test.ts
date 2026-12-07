// A connector's time limit in words (D249), as the connector's page, the
// connectors list and a request say it.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';
import { askedDatesWords, limited, windowLine, windowWords } from '../app/pages/searchWindow';
import type { Connection, SearchWindow } from '../app/types';

const w = (
  from: string | null,
  to: string | null,
  field: SearchWindow['field'] = 'received',
  dates: Partial<SearchWindow> = {},
): SearchWindow => ({
  from,
  to,
  from_date: null,
  to_date: null,
  field,
  ...dates,
});

// Days are written in the reader's locale, so each test picks its reader
// rather than taking the language of the machine it runs on.
function readerIn(locale: string) {
  vi.restoreAllMocks();
  const own = (date: Date, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) =>
    Intl.DateTimeFormat(locales, options).format(date);
  vi.spyOn(Date.prototype, 'toLocaleDateString').mockImplementation(function (
    this: Date,
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) {
    return own(this, locales ?? locale, options);
  });
}

describe('a time limit in words', () => {
  beforeEach(() => readerIn('en-GB'));
  afterEach(() => vi.restoreAllMocks());

  test('periods from today', () => {
    expect(windowWords(null)).toBe('Any time');
    expect(windowWords(w(null, null))).toBe('Any time');
    expect(windowWords(w('-P6M', null))).toBe('Last 6 months');
    expect(windowWords(w('-P1Y', 'P0D'))).toBe('Last year');
    expect(windowWords(w('-P1W', null))).toBe('Last week');
    expect(windowWords(w('-P2W', null))).toBe('Last 2 weeks');
    expect(windowWords(w('-P1D', null))).toBe('Last 1 day');
    expect(windowWords(w('P0D', 'P3M', 'start'))).toBe('Next 3 months');
    expect(windowWords(w('P0D', 'P1M', 'start'))).toBe('Next month');
    expect(windowWords(w('-P1M', 'P3M', 'start'))).toBe('1 month ago to 3 months ahead');
    expect(windowWords(w('-P1W', 'P1W', 'start'))).toBe('1 week ago to 1 week ahead');
    expect(windowWords(w(null, 'P1W', 'start'))).toBe('Until 1 week ahead');
  });

  test("days, in the reader's words", () => {
    const since = windowWords(w('2025-05-20', null, 'received', { from_date: '2025-05-20' }));
    expect(since).toMatch(/^Since 20 May 2025$/);
    expect(
      windowWords(
        w('2025-01-01', '2025-06-30', 'modified', {
          from_date: '2025-01-01',
          to_date: '2025-06-30',
        }),
      ),
    ).toMatch(/^1 Jan 2025 to 30 Jun 2025$/);
    readerIn('en-US');
    expect(windowWords(w('2025-05-20', null, 'received', { from_date: '2025-05-20' }))).toBe(
      'Since May 20, 2025',
    );
  });

  test("a connector's line names what it keeps to", () => {
    expect(windowLine(w('-P6M', null))).toBe('Emails received in the last 6 months');
    expect(windowLine(w('-P1W', null))).toBe('Emails received in the last week');
    expect(windowLine(w(null, null, 'modified'))).toBe('Documents changed at any time');
    expect(windowLine(w('-P1M', 'P3M', 'start'))).toBe('Events 1 month ago to 3 months ahead');
  });

  test('only a connector with a limit is limited', () => {
    const c = (search_window: SearchWindow | null) => ({ search_window }) as Connection;
    expect(limited(c(null))).toBe(false);
    expect(limited(c(w(null, null)))).toBe(false);
    expect(limited(c(w('-P1W', null)))).toBe(true);
  });

  test('the days a documents or tasks request names', () => {
    expect(askedDatesWords({ from: null, to: '2025-11-12', field: 'modified' })).toBe(
      'changed up to 12 Nov 2025',
    );
    expect(askedDatesWords({ from: '2025-11-01', to: null, field: 'created' })).toBe(
      'added from 1 Nov 2025',
    );
    expect(askedDatesWords({ from: '2025-11-01', to: '2025-11-12', field: 'modified' })).toBe(
      'changed 1 Nov 2025 – 12 Nov 2025',
    );
    expect(askedDatesWords({ from: '2025-11-01', to: null, field: 'received' })).toBe('');
    expect(askedDatesWords(undefined)).toBe('');
  });
});
