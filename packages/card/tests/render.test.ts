import { openCardHost, type CardHost } from '@embassys/card-host';
import { people } from '@embassys/people';
import { mkdir, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { CARD_HTML } from '../src/index.ts';

const { olive, kai, noor } = people;
const owner = { handle: olive.handle, display_name: olive.name };

let host: CardHost;
// Starting and closing Chromium can take longer than the default hook timeout under load.
beforeAll(async () => {
  host = await openCardHost();
}, 30_000);
afterAll(
  () =>
    Promise.race([
      host?.close().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 20_000).unref()),
    ]),
  30_000,
);

const message = (more: Record<string, unknown>) => ({
  id: 'm1',
  from: `${kai.name} <${kai.email}>`,
  to: [olive.email],
  cc: [],
  subject: 'Your receipt',
  received_at: '2026-10-18T09:00:00Z',
  snippet: 'Your receipt is ready',
  attachments: [],
  ...more,
});

function emails(records: object[]) {
  return {
    content: [],
    structuredContent: {
      status: 'succeeded',
      owner,
      data: { records, next_cursor: null },
      view: { kind: 'email.search' },
    },
  };
}

const anchors = (html: string) => [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);

describe('links in an email', () => {
  test("the list's preview lines show a link's words, never its Markdown or address", async () => {
    const tracking = 'https://click.example.com/ls/click?upn=u001.Qm9n';
    const card = await host.render({
      html: CARD_HTML,
      toolResult: emails([
        message({ id: 'm1', snippet: `Read [the report](${tracking}) today` }),
        // A message with its text and no snippet: the list shows the start of its text.
        message({
          id: 'm2',
          subject: 'Plans',
          snippet: undefined,
          body_text: `See [here](${tracking}).`,
        }),
      ]),
      waitForText: 'the report',
    });
    expect(card.errors).toEqual([]);
    const previews = [...card.html.matchAll(/<span class="mail-snippet">([\s\S]*?)<\/span>/g)].map(
      (m) => m[1],
    );
    expect(previews).toEqual(['Read the report today', 'See here.']);
    expect(card.html).not.toContain('](https');
  });

  test("a plain-text body's links show their words or a short address, opened by the host", async () => {
    const tracking =
      'https://click.example.com/ls/click?upn=u001.Qm9ndXMtdHJhY2tpbmctdG9rZW4&utm_source=news';
    const card = await host.render({
      html: CARD_HTML,
      toolResult: emails([
        message({
          // As the server writes an HTML email's anchors (D241), with a bare address beside them.
          body_text: `Read [our new report](${tracking}) or https://example.com/r/2026?id=1.\nQuestions: ${noor.email}\nNot a link: javascript:alert(1) [Pay](javascript:alert(1))`,
        }),
      ]),
      waitForText: 'our new report',
      click: ['.email-body a[href^="https://click"]', '.email-body a[href^="mailto:"]'],
    });
    await mkdir('test-results/cards', { recursive: true });
    await writeFile('test-results/cards/email-links-light.png', card.screenshot);
    expect(card.errors).toEqual([]);
    const links = anchors(card.html);
    expect(links).toHaveLength(3);
    expect(links[0]).toMatch(/>our new report<\/a>$/);
    expect(links[0]).toContain(`title="${tracking.replace(/&/g, '&amp;')}"`);
    expect(links[0]).toContain('rel="noopener noreferrer"');
    expect(links[1]).toMatch(/>example\.com\/r\/…<\/a>$/);
    expect(links[1]).toContain('title="https://example.com/r/2026?id=1"');
    expect(links[2]).toContain(`href="mailto:${noor.email}"`);
    // Neither the long addresses nor the Markdown are shown, and nothing unsafe is a link.
    expect(card.text).not.toContain('click.example.com');
    expect(card.text).not.toContain('](https');
    expect(card.html).not.toMatch(/href="javascript:/);
    // Clicking asks the host to open the link; the card's own frame never goes anywhere.
    expect(card.openedLinks).toEqual([tracking, `mailto:${noor.email}`]);
    expect(card.navigated).toBe(false);
  }, 30_000);

  test("an HTML body's links keep their words, show where they lead, and drop unsafe targets", async () => {
    const card = await host.render({
      html: CARD_HTML,
      toolResult: emails([
        message({
          body_text: null,
          body_html:
            '<p>Pay <a href="javascript:alert(1)">here</a> or <a href="https://example.com/pay" title="Your bank">at your bank</a>' +
            ' or <a href="data:text/html,x">there</a>.</p>',
        }),
      ]),
      waitForText: 'at your bank',
      click: ['.email-html a[href]'],
    });
    expect(card.errors).toEqual([]);
    const links = anchors(card.html);
    expect(links).toHaveLength(3);
    const safe = links.find((a) => a.includes('at your bank'))!;
    // Its title is where it leads, not the words the sender chose.
    expect(safe).toContain('title="https://example.com/pay"');
    expect(safe).toContain('rel="noopener noreferrer"');
    expect(safe).not.toContain('Your bank');
    for (const unsafe of links.filter((a) => a !== safe)) expect(unsafe).not.toContain('href=');
    expect(card.openedLinks).toEqual(['https://example.com/pay']);
    expect(card.navigated).toBe(false);
  }, 30_000);
});

const at = (start: string, end: string) => ({
  kind: 'timed',
  start,
  end,
  timezone: 'UTC',
});
const event = (id: string, title: string, hour: number, more: Record<string, unknown>) => ({
  id,
  title,
  time: at(
    `2026-10-18T${String(hour).padStart(2, '0')}:00:00.000Z`,
    `2026-10-18T${String(hour + 1).padStart(2, '0')}:00:00.000Z`,
  ),
  status: 'confirmed',
  description: null,
  location: null,
  attendees: [],
  meeting_url: null,
  ...more,
});

function calendar(records: object[]) {
  return {
    content: [],
    structuredContent: {
      status: 'succeeded',
      owner,
      data: { records, next_cursor: null },
      view: {
        kind: 'calendar.events',
        window: { start: '2026-10-18T00:00:00Z', end: '2026-10-19T00:00:00Z' },
      },
    },
  };
}

describe('calendars told apart', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`each calendar has its colour and the legend names them, in ${theme} mode`, async () => {
      const card = await host.render({
        html: CARD_HTML,
        theme,
        toolResult: calendar([
          event('e1', 'Standup', 9, {
            account: kai.email,
            account_id: 'c1',
            calendar: { id: 'primary', name: 'Work', color: '#e74856' },
          }),
          event('e2', 'Dentist', 11, {
            account: kai.email,
            account_id: 'c1',
            calendar: { id: 'fam', name: 'Family', color: null },
          }),
          event('e3', 'Lunch', 13, {
            account: noor.email,
            account_id: 'c2',
            calendar: { id: 'primary', name: 'Home', color: null },
          }),
        ]),
        waitForText: 'Standup',
        click: ['.calendar-event[aria-label^="Dentist"]'],
      });
      await mkdir('test-results/cards', { recursive: true });
      await writeFile(`test-results/cards/calendars-${theme}.png`, card.screenshot);
      expect(card.errors).toEqual([]);
      const legend = /<ul class="calendar-legend calendar-keys"[^>]*>([\s\S]*?)<\/ul>/.exec(
        card.html,
      );
      expect(legend?.[1]).toContain('Work');
      expect(legend?.[1]).toContain('Family');
      expect(legend?.[1]).toContain('Home');
      const button = (title: string) =>
        new RegExp(`<button[^>]*aria-label="${title}[^"]*"[^>]*>`).exec(card.html)?.[0] ?? '';
      expect(button('Standup')).toMatch(/class="[^"]*tagged/);
      expect(button('Standup')).toContain('--calendar-color: #e74856');
      expect(button('Standup')).toContain('aria-label="Standup, 09:00 to 10:00, Work"');
      const family = /--calendar-color: (var\(--calendar-\d\))/.exec(button('Dentist'))?.[1];
      const home = /--calendar-color: (var\(--calendar-\d\))/.exec(button('Lunch'))?.[1];
      expect(family).toBeDefined();
      expect(home).toBeDefined();
      expect(family).not.toBe(home);
      // The open event names its calendar.
      expect(card.text).toMatch(/Calendar\s+Family/);
    }, 30_000);
  }

  test('events from two accounts that name no calendar are told apart by account', async () => {
    const card = await host.render({
      html: CARD_HTML,
      toolResult: calendar([
        event('e1', 'Standup', 9, { account: kai.email, account_id: 'c1' }),
        event('e2', 'Lunch', 13, { account: noor.email, account_id: 'c2' }),
      ]),
      waitForText: 'Standup',
    });
    expect(card.errors).toEqual([]);
    expect(card.html).toContain('calendar-keys');
    expect(card.html.match(/class="calendar-event[^"]*tagged/g)).toHaveLength(2);
  }, 30_000);

  test('one calendar draws as before, with no legend', async () => {
    const card = await host.render({
      html: CARD_HTML,
      toolResult: calendar([
        event('e1', 'Standup', 9, { calendar: { id: 'primary', name: 'Work', color: '#e74856' } }),
        event('e2', 'Lunch', 13, { calendar: { id: 'primary', name: 'Work', color: '#e74856' } }),
      ]),
      waitForText: 'Standup',
    });
    expect(card.errors).toEqual([]);
    expect(card.html).not.toContain('calendar-keys');
    expect(card.html).not.toContain('tagged');
  }, 30_000);
});

describe('sent email attachments', () => {
  test('renders attachments on a sent email action receipt', async () => {
    const card = await host.render({
      html: CARD_HTML,
      toolResult: {
        content: [],
        structuredContent: {
          status: 'succeeded',
          owner,
          data: { status: 'sent', message_id: 'm-sent-1' },
          view: { kind: 'email.send' },
        },
        _meta: {
          'ai.embassys/records': [
            {
              id: 'm-sent-1',
              to: [noor.email],
              subject: 'Quarterly report',
              body_text: 'See attached.',
              attachments: [
                { filename: 'report.pdf', media_type: 'application/pdf', size_bytes: 2048 },
              ],
            },
          ],
        },
      },
      waitForText: 'Quarterly report',
    });
    expect(card.errors).toEqual([]);
    expect(card.text).toContain('report.pdf');
    expect(card.text).toContain('application/pdf');
    expect(card.text).toContain('2 KB');
  }, 30_000);

  test('renders a clean waiting state for upload_required', async () => {
    const card = await host.render({
      html: CARD_HTML,
      toolResult: {
        content: [],
        structuredContent: {
          status: 'upload_required',
          stage: 'upload',
          terminal: false,
          owner,
          uploads: [
            {
              upload_id: 'upl-1',
              filename: 'report.pdf',
              media_type: 'application/pdf',
              size_bytes: 2048,
              upload_url: 'https://embassy.example/v1/attachment-upload/upl-1',
              upload_token: 'tok',
              expires_at: '2026-10-18T12:15:00Z',
            },
          ],
          message: 'Upload the requested attachment files before continuing.',
          next_step: 'Upload each file then call send_email again.',
        },
      },
      waitForText: 'Uploading attachments',
    });
    expect(card.errors).toEqual([]);
    expect(card.text).toContain('Uploading attachments');
    expect(card.text).toContain('Uploading in chat');
  }, 30_000);
});
