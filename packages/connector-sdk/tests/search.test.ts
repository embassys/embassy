import { describe, expect, test } from 'vite-plus/test';
import {
  canonicalSearch,
  normalizeSearch,
  parseSearch,
  searchImplies,
  searchMatches,
  type SearchedMessage,
  wordsBegin,
} from '../src/index.ts';

// Shared cases, so both implementations read a search the same way.
describe('email search', () => {
  test.each([
    ['invoice', 'invoice'],
    [
      'from:billing@acme.com subject:"March invoice"',
      'from:billing@acme.com OR subject:"March invoice"',
    ],
    [
      'from:a@b.com AND (receipt OR invoice) -spam',
      'from:a@b.com AND (receipt OR invoice) AND NOT spam',
    ],
    ['-"out of office" +invoice', 'invoice AND NOT "out of office"'],
    ['to:Me@X.com || cc:me@x.com', 'to:me@x.com OR cc:me@x.com'],
    [
      'subject:report && date:[2026-01-01 TO 2026-01-31]',
      'subject:report AND date:[2026-01-01 TO 2026-01-31]',
    ],
    ['date:2026-03-04', 'date:[2026-03-04 TO 2026-03-04]'],
  ])('%s has one spelling', (query, canonical) => {
    expect(canonicalSearch(parseSearch(query))).toBe(canonical);
    expect(normalizeSearch(canonical)).toBe(canonical);
  });

  test.each([
    ['foo*', 'query_operator_unsupported'],
    ['invoice~2', 'query_operator_unsupported'],
    ['body:secret', 'query_field_unsupported'],
    ['NOT from:boss@x.com', 'query_only_excludes'],
    ['date:[tomorrow TO *]', 'query_date_invalid'],
    ['date:2026-02-30', 'query_date_invalid'],
    ['from:(a b)', 'query_field_group_unsupported'],
    ['(unclosed', 'query_invalid'],
    ['', 'query_invalid'],
    ['x'.repeat(501), 'query_invalid'],
    ['((((((((((a))))))))))', 'query_too_complex'],
  ])('refuses %s with %s', (query, reason) => {
    expect(() => parseSearch(query)).toThrow(
      expect.objectContaining({ reason: 'invalid_input', detail: reason }),
    );
  });

  const message: SearchedMessage = {
    from: 'Billing <billing@acme.com>',
    to: ['owner@example.test'],
    cc: [],
    subject: 'Your March invoice',
    date: '2026-03-04T09:00:00Z',
  };

  test.each([
    ['from:billing@acme.com', true],
    ['from:someone@else.com', false],
    ['+from:someone@else.com +invoice', false],
    ['+from:billing@acme.com +invoice', true],
    ['subject:invoice -from:billing@acme.com', false],
    ['date:[2026-03-01 TO 2026-03-31]', true],
    ['date:[2026-04-01 TO *]', false],
    ['date:{2026-03-04 TO *]', false],
  ])('release check: %s → %s', (query, released) => {
    expect(searchMatches(parseSearch(query), message)).toBe(released);
  });
});

describe('emailSearch', () => {
  test('rewrites to the canonical spelling and refuses with the reason', async () => {
    const { emailSearch } = await import('../src/index.ts');
    expect(emailSearch.parse('to:Me@X.com || cc:me@x.com')).toBe('to:me@x.com OR cc:me@x.com');
    const refused = emailSearch.safeParse('foo*');
    expect(refused.error?.issues[0]?.message).toBe('query_operator_unsupported');
  });
});

describe('a narrower search (D248)', () => {
  const implies = (asked: string, approved: string) =>
    searchImplies(parseSearch(asked), parseSearch(approved));

  test.each([
    ['report', 'rep'],
    ['Report', 'rep'],
    ['rep AND march', 'rep'],
    ['report OR repair', 'rep'],
    ['rep', 'rep OR invoice'],
    ['from:kai.k@example.com', 'from:kai'],
    ['subject:"march report"', 'subject:march'],
    ['"march reports due"', '"march report"'],
    ['date:[2026-02-01 TO 2026-02-10] AND rep', 'date:[2026-01-01 TO 2026-03-01]'],
    ['rep AND NOT spam', 'rep AND NOT spam'],
    ['(rep AND march) OR (report AND april)', 'rep'],
  ])('%s is covered by %s', (asked, approved) => {
    expect(implies(asked, approved)).toBe(true);
  });

  test.each([
    ['prep', 'rep'],
    ['re', 'rep'],
    ['rep OR invoice', 'rep'],
    ['rep', 'rep AND march'],
    ['from:rep@example.com', 'rep'],
    ['rep', 'subject:rep'],
    ['from:bob@kai.example.com', 'from:kai'],
    ['"april march report"', '"march reports"'],
    ['date:[2026-01-01 TO 2026-03-02]', 'date:[2026-01-01 TO 2026-03-01]'],
    ['date:{2026-01-01 TO 2026-03-01]', 'date:{2026-01-01 TO 2026-03-01}'],
    // Under NOT a longer word leaves out less, so it is not narrower.
    ['rep AND NOT spammer', 'rep AND NOT spam'],
    ['rep', 'rep AND NOT spam'],
  ])('%s is not covered by %s', (asked, approved) => {
    expect(implies(asked, approved)).toBe(false);
  });

  test('words begin words, in order', () => {
    expect(wordsBegin('march rep', 'in march reports')).toBe(true);
    expect(wordsBegin('march rep', 'march in reports')).toBe(false);
    expect(wordsBegin('rep', 'prep')).toBe(false);
    expect(wordsBegin(' ', 'anything')).toBe(false);
  });
});
