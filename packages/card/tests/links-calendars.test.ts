import { people } from '@embassys/people';
import { describe, expect, test } from 'vite-plus/test';
import { accountChoices, accountRequiredCopy, hasCalendarChoices } from '../app/accounts.ts';
import { pageCalendars, PALETTE_SIZE } from '../app/calendars.ts';
import { linkParts, safeHref, shortAddress } from '@embassys/design/links';

const { kai, noor } = people;

describe('links in plain text', () => {
  test('a Markdown link shows its words; a bare address its host and the start of its path', () => {
    const tracking = 'https://click.example.com/ls/click?upn=u001.Qm9n&utm_source=news';
    expect(
      linkParts(
        `Read [our new report](${tracking}) or https://example.com/news/2026/11/plan?ref=x. Ask ${kai.email}.`,
      ),
    ).toEqual([
      'Read ',
      { text: 'our new report', href: tracking, title: tracking },
      ' or ',
      {
        text: 'example.com/news/…',
        href: 'https://example.com/news/2026/11/plan?ref=x',
        title: 'https://example.com/news/2026/11/plan?ref=x',
      },
      '. Ask ',
      { text: kai.email, href: `mailto:${kai.email}`, title: kai.email },
      '.',
    ]);
  });

  test('short addresses', () => {
    expect(shortAddress('https://www.example.com/')).toBe('example.com');
    expect(shortAddress('https://example.com/?id=1')).toBe('example.com/…');
    expect(shortAddress('https://example.com/news')).toBe('example.com/news');
    expect(shortAddress('https://example.com/news/a')).toBe('example.com/news/…');
    expect(shortAddress('https://example.com/Qm9ndXMtdHJhY2tpbmctdG9rZW4/a')).toBe(
      'example.com/Qm9ndXMtdHJhY2tpbmct…',
    );
    expect(shortAddress(`mailto:${noor.email}?subject=Hi`)).toBe(noor.email);
  });

  test("a link's escaped brackets, a mail link, and words that claim another address", () => {
    expect(linkParts('[Help \\[FAQ\\]](https://example.com/help_%28faq%29)')).toEqual([
      {
        text: 'Help [FAQ]',
        href: 'https://example.com/help_%28faq%29',
        title: 'https://example.com/help_%28faq%29',
      },
    ]);
    expect(linkParts(`[Write to us](mailto:${kai.email})`)).toEqual([
      { text: 'Write to us', href: `mailto:${kai.email}`, title: `mailto:${kai.email}` },
    ]);
    // Words that look like one address but lead to another show where it leads.
    expect(linkParts('[bank.example.com](https://elsewhere.example.net/login)')).toEqual([
      {
        text: 'elsewhere.example.net/login',
        href: 'https://elsewhere.example.net/login',
        title: 'https://elsewhere.example.net/login',
      },
    ]);
    expect(linkParts('[example.com/a](https://example.com/a)')[0]).toMatchObject({
      text: 'example.com/a',
    });
  });

  test("a sentence's punctuation is not part of the address; a bracket the address opened is", () => {
    expect(linkParts('(see https://example.com/a).')).toEqual([
      '(see ',
      { text: 'example.com/a', href: 'https://example.com/a', title: 'https://example.com/a' },
      ').',
    ]);
    expect(linkParts('https://example.com/wiki/A_(b), then')[0]).toMatchObject({
      href: 'https://example.com/wiki/A_(b)',
    });
  });

  test('nothing but http(s) and mail addresses is ever a link', () => {
    for (const text of [
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'ftp://example.com/x',
      'file:///etc/passwd',
      '[Pay](javascript:alert(1))',
      '[Win](data:text/html,x)',
    ])
      expect(linkParts(text).every((part) => typeof part === 'string')).toBe(true);
    expect(safeHref('javascript:alert(1)')).toBeUndefined();
    expect(safeHref('data:text/html,x')).toBeUndefined();
    expect(safeHref(' https://example.com')).toBe('https://example.com/');
    expect(linkParts('plain words only')).toEqual(['plain words only']);
  });
});

const event = (id: string, more: Record<string, unknown>) => ({ id, title: id, ...more });

describe('calendars on a page', () => {
  test('each calendar keeps the colour its provider gave it, else a palette colour no other has', () => {
    const page = pageCalendars([
      event('a', {
        account: kai.email,
        account_id: 'c1',
        calendar: { id: 'primary', name: 'Work', color: '#E74856' },
      }),
      event('b', {
        account: kai.email,
        account_id: 'c1',
        calendar: { id: 'fam', name: 'Family', color: null },
      }),
      event('c', {
        account: noor.email,
        account_id: 'c2',
        calendar: { id: 'primary', name: 'Home', color: null },
      }),
      event('d', {
        account: kai.email,
        account_id: 'c1',
        calendar: { id: 'primary', name: 'Work', color: '#E74856' },
      }),
    ]);
    expect(page.several).toBe(true);
    expect(page.legend.map((t) => t.label)).toEqual(['Work', 'Family', 'Home']);
    expect(page.tags.map((t) => t?.label)).toEqual(['Work', 'Family', 'Home', 'Work']);
    expect(page.tags[0]!.color).toBe('#e74856');
    const palette = page.legend.slice(1).map((t) => t.color);
    for (const color of palette) expect(color).toMatch(/^var\(--calendar-[0-7]\)$/);
    expect(new Set(palette).size).toBe(2);
    // The same calendars always get the same colours.
    expect(
      pageCalendars([
        event('b', {
          account: kai.email,
          account_id: 'c1',
          calendar: { id: 'fam', name: 'Family', color: null },
        }),
      ]).legend[0]!.color,
    ).toBe(page.tags[1]!.color);
  });

  test("a colour that is not #rrggbb is never used as the provider's", () => {
    const page = pageCalendars([
      event('a', {
        account_id: 'c1',
        calendar: { id: 'x', name: 'X', color: 'red;background:url(//example.com)' },
      }),
      event('b', { account_id: 'c2', calendar: { id: 'y', name: 'Y', color: null } }),
    ]);
    expect(page.tags[0]!.color).toMatch(/^var\(--calendar-[0-7]\)$/);
  });

  test('accounts stand for calendars an event does not name; one calendar needs no legend', () => {
    const mixed = pageCalendars([
      event('a', { account: kai.email, account_id: 'c1' }),
      event('b', { account: noor.email, account_id: 'c2' }),
    ]);
    expect(mixed.several).toBe(true);
    expect(mixed.legend.map((t) => [t.label, t.named])).toEqual([
      [kai.email, false],
      [noor.email, false],
    ]);
    const one = pageCalendars([
      event('a', { calendar: { id: 'primary', name: 'Work', color: null } }),
      event('b', { calendar: { id: 'primary', name: 'Work', color: null } }),
    ]);
    expect(one.several).toBe(false);
    expect(pageCalendars([event('a', {})]).tags).toEqual([undefined]);
  });

  test('two calendars with one name say whose they are, and many still each get a colour', () => {
    const page = pageCalendars([
      event('a', {
        account: kai.email,
        account_id: 'c1',
        calendar: { id: 'p1', name: 'Calendar', color: null },
      }),
      event('b', {
        account: noor.email,
        account_id: 'c2',
        calendar: { id: 'p2', name: 'Calendar', color: null },
      }),
    ]);
    expect(page.legend.map((t) => t.label)).toEqual([
      `Calendar (${kai.email})`,
      `Calendar (${noor.email})`,
    ]);
    const many = pageCalendars(
      Array.from({ length: PALETTE_SIZE }, (_, i) =>
        event(`e${i}`, {
          account_id: 'c1',
          calendar: { id: `cal${i}`, name: `Calendar ${i}`, color: null },
        }),
      ),
    );
    expect(new Set(many.legend.map((t) => t.color)).size).toBe(PALETTE_SIZE);
  });

  test('accountRequiredCopy and accountChoices format calendar destinations cleanly', () => {
    const singleAccount = {
      accounts: [
        {
          account_id: 'c1',
          account: kai.email,
          calendar_id: 'primary',
          calendar: 'Work',
          primary: true,
        },
        { account_id: 'c1', account: kai.email, calendar_id: 'fam@cal', calendar: 'Family' },
      ],
    };
    expect(hasCalendarChoices(singleAccount)).toBe(true);
    expect(accountChoices(singleAccount)).toEqual(['Work (Default)', 'Family']);
    expect(accountRequiredCopy('account_required', undefined, singleAccount)[0]).toBe(
      'Choose a calendar',
    );

    const multiAccount = {
      accounts: [
        {
          account_id: 'c1',
          account: kai.email,
          calendar_id: 'primary',
          calendar: 'Work',
          primary: true,
        },
        {
          account_id: 'c2',
          account: noor.email,
          calendar_id: 'primary',
          calendar: 'Personal',
          primary: true,
        },
      ],
    };
    expect(accountChoices(multiAccount)).toEqual([
      `${kai.email} — Work (Default)`,
      `${noor.email} — Personal (Default)`,
    ]);
  });
});
