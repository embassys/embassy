import { describe, expect, test } from 'vite-plus/test';
import { people } from '@embassys/people';
import { addresses, bounded, flattenMarkup } from '../src/index.ts';

const kai = people.kai.email;

describe('flattenMarkup, the one sanitizer for provider text', () => {
  test.each([
    ['tags become the words they wrapped', '<p>Hi <b>there</b></p>after', 'Hi there\n\nafter'],
    ['scripts, styles and templates go', 'a<script>evil()</script><style>p{}</style>b', 'a b'],
    ['a line break, and blocks end paragraphs', 'a<br>b<br/>c</div>d', 'a\nb\nc\n\nd'],
    ['named references', 'a&nbsp;&amp;&lt;&gt;&quot;&apos;b', 'a &<>"\'b'],
    ['named references in any case', '&AMP;&Lt;', '&<'],
    ['decimal and hexadecimal references', '&#39;&#169;&#x263A;', "'©☺"],
    ['a code point out of range is a space', 'a&#x110000;b&#0;c', 'a b c'],
    ['an unknown reference stays as it is', '&bogus; &amp', '&bogus; &amp'],
    ['a tag spelled in references never comes out live', 'x &lt;script&gt;y', 'x y'],
    [
      'control characters go, CR and tabs collapse',
      'bell\u0007 and\r\nCRLF\t\ttab',
      'bell and\nCRLF tab',
    ],
    ['runs of blank lines become one', '<p>a</p><p></p><p>b</p>', 'a\n\nb'],
    ['plain text is left as it is', 'Lunch at 12', 'Lunch at 12'],
  ])('%s', (_name, html, text) => {
    expect(flattenMarkup(html)).toBe(text);
  });
});

describe('flattenMarkup keeps where a link leads', () => {
  test.each([
    [
      'an anchor is a Markdown link of its words, its address decoded once',
      '<p>See <a class="x" href="https://example.com/a?x=1&amp;y=2">the plan</a> today</p>',
      'See [the plan](https://example.com/a?x=1&y=2) today',
    ],
    [
      'in single quotes or none',
      "<a href='http://example.com/b'>B</a> <a href=https://example.com/c>C</a>",
      '[B](http://example.com/b) [C](https://example.com/c)',
    ],
    [
      'an anchor whose words are its address is said once',
      '<a href="https://example.com/">https://example.com</a>',
      'https://example.com/',
    ],
    [
      'a mail link is the address it writes to',
      `<a href="mailto:${kai}?subject=Hi">Write to us</a> or <a href="mailto:${kai}">${kai}</a>`,
      `[Write to us](mailto:${kai}?subject=Hi) or ${kai}`,
    ],
    [
      'any other target is dropped: only the words stay',
      '<a href="javascript:alert(1)">Pay</a> <a href="data:text/html,x">Win</a> <a href="https://exa mple.com">Odd</a>',
      'Pay Win Odd',
    ],
    [
      "plain text's link in angle brackets keeps its address, without guessing its words",
      'Read it <https://example.com/a>',
      'Read it https://example.com/a',
    ],
    [
      "Outlook's link written against its words",
      'Read it<https://example.com/a> now',
      'Read it https://example.com/a now',
    ],
    ['a sender in angle brackets keeps the address', `Kai <${kai}> wrote:`, `Kai ${kai} wrote:`],
    [
      'something in angle brackets with a space is still a tag',
      'a<https://example.com onload=x>b',
      'a b',
    ],
    [
      'an address spelled in references never comes back in brackets',
      'x &lt;https://example.com&gt; y',
      'x y',
    ],
  ])('%s', (_name, html, text) => {
    expect(flattenMarkup(html)).toBe(text);
    // Flattening again, as the core does after a connector, changes nothing.
    expect(flattenMarkup(flattenMarkup(html))).toBe(text);
  });
});

describe('flattenMarkup on mail as providers send it', () => {
  const tracking =
    'https://click.example.com/ls/click?upn=u001.Qm9ndXMtdHJhY2tpbmctdG9rZW4&amp;utm_source=news&amp;utm_medium=email';
  const decoded = tracking.replace(/&amp;/g, '&');

  test('a newsletter: nested words, a button around a table, a picture-only link', () => {
    const html =
      `<table><tr><td><a href="${tracking}"><img src="https://example.com/logo.png" alt="Example News"></a></td></tr></table>` +
      `<h1>This week</h1><p>Read <a href="${tracking}"><b>our <i>new</i></b> report</a> before Friday.</p>` +
      `<table role="presentation"><tr><td><a href="${tracking}" style="padding:12px"><table><tr><td><span>Shop\n  now</span></td></tr></table></a></td></tr></table>` +
      `<a href="${tracking}"><img src="https://example.com/x.png"></a>` +
      '<p>Questions (or [notes])? <a href="https://example.com/help_(faq)">Help [FAQ]</a></p>';
    expect(flattenMarkup(html)).toBe(
      `[Example News](${decoded})\n\nThis week\n\n` +
        `Read [our new report](${decoded}) before Friday.\n\n` +
        `[Shop now](${decoded})\n\n${decoded} ` +
        'Questions (or [notes])? [Help \\[FAQ\\]](https://example.com/help_%28faq%29)',
    );
  });

  test("Gmail's and Outlook's plain text keep the address, since which words it belongs to is a guess", () => {
    const gmail = `Read our new report <${decoded}>\nbefore Friday.`;
    const outlook = `Read our new report<${decoded}> before Friday.`;
    expect(flattenMarkup(gmail)).toBe(`Read our new report ${decoded}\nbefore Friday.`);
    expect(flattenMarkup(outlook)).toBe(`Read our new report ${decoded} before Friday.`);
  });

  test('a link spelled in references, or words that spell a tag, stay inert', () => {
    expect(flattenMarkup('<a href="https://example.com/a">&lt;script&gt;x</a>')).toBe(
      '[x](https://example.com/a)',
    );
    expect(flattenMarkup('<a href="https://example.com/a">\uE0000\uE001</a>')).toBe(
      '[0](https://example.com/a)',
    );
  });
});

describe('helpers', () => {
  test('addresses from a header, lower-cased', () => {
    expect(addresses('"Amy" <Amy@Example.com>, bob@example.com')).toEqual([
      'amy@example.com',
      'bob@example.com',
    ]);
    expect(addresses(undefined)).toEqual([]);
  });

  test('bounded keeps the order and never runs more than its limit at once', async () => {
    let running = 0;
    let most = 0;
    const out = await bounded([3, 1, 2, 5, 4], 2, async (n) => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([30, 10, 20, 50, 40]);
    expect(most).toBe(2);
  });
});
