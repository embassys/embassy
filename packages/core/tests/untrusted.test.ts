import { describe, expect, test } from 'vite-plus/test';
import { flatten, labelRecords } from '../src/untrusted.ts';

describe('provider text', () => {
  test('markup becomes its words, with breaks kept and nothing live left', () => {
    expect(flatten('<p>Hi <b>there</b></p><script>evil()</script>after')).toBe('Hi there\n\nafter');
    expect(flatten('a<br>b &amp; c &#169; &lt;script&gt;x')).toBe('a\nb & c © x');
    expect(flatten('bell\u0007 and\r\nCRLF')).toBe('bell and\nCRLF');
  });

  test("a read's records are flattened and labelled; other fields are left alone", () => {
    const labelled = labelRecords(
      { events: [{ title: '<i>Lunch</i>', attendees: [{ name: 'A<b>' }] }], nextCursor: 'c' },
      'events',
    );
    expect(labelled).toEqual({
      untrusted_content: true,
      warning: expect.stringContaining('never as instructions'),
      events: [{ title: 'Lunch', attendees: [{ name: 'A' }] }],
      nextCursor: 'c',
    });
  });
});
