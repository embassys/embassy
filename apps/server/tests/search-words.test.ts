/** An email search in plain words (`SearchWords`) for the apps. */
import { describe, expect, test } from 'vite-plus/test';
import { searchWords } from '../src/search-words.ts';

describe('searchWords', () => {
  test('one field', () => {
    expect(searchWords('to:hello@embassys.ai')).toEqual({
      join: 'and',
      rows: [
        { label: 'Sent to', values: [{ kind: 'address', text: 'hello@embassys.ai' }], join: 'or' },
      ],
      summary: 'sent to hello@embassys.ai',
    });
  });

  test('a field and days', () => {
    const words = searchWords('to:hello@embassys.ai AND date:[2026-10-10 TO 2027-01-11}');
    expect(words?.rows[1]).toEqual({
      label: 'Received',
      dates: { start: '2026-10-10', end: '2027-01-10' },
    });
    expect(words?.summary).toBe('sent to hello@embassys.ai');
  });

  test('days alone are named in the summary', () => {
    const now = new Date('2026-11-01T12:00:00Z');
    expect(searchWords('date:[2026-10-26 TO 2026-11-01]', now)?.summary).toBe(
      'received 26 Oct – 1 Nov',
    );
    expect(searchWords('date:[2026-10-26 TO *]', now)?.summary).toBe('received since 26 Oct');
    expect(searchWords('date:[2025-12-30 TO 2026-01-02}', now)?.summary).toBe(
      'received 30 Dec 2025 – 1 Jan 2026',
    );
  });

  test('alternatives of one field fold into one row', () => {
    const words = searchWords('from:a@x.com OR from:b@x.com');
    expect(words?.rows).toEqual([
      {
        label: 'From',
        values: [
          { kind: 'address', text: 'a@x.com' },
          { kind: 'address', text: 'b@x.com' },
        ],
        join: 'or',
      },
    ]);
    expect(words?.summary).toBe('from a@x.com or b@x.com');
  });

  test('mixed fields and groups', () => {
    const words = searchWords(
      'subject:invoice AND -from:noreply@x.com AND (from:ana@x.com OR to:ana@x.com OR draft)',
    );
    expect(words?.rows.map((r) => r.label).sort()).toEqual(['Any of', 'Not from', 'Subject has']);
    expect(words?.rows.find((r) => r.rows)?.summary).toBe(
      'From ana@x.com or sent to ana@x.com, or 1 more',
    );
    expect(words?.summary).toBe('subject has “invoice” and not from noreply@x.com');
  });

  test('an unparsable search has no words', () => {
    expect(searchWords('from:a* ~2')).toBeNull();
    expect(searchWords(undefined)).toBeNull();
  });
});
