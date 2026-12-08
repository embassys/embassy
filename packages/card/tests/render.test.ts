import {
  assertHealthyCard,
  HOST_PROFILES,
  openCardHost,
  type CardHost,
  type HostProfileName,
} from '@embassys/card-host';
import { people } from '@embassys/people';
import { mkdir, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { CARD_HTML, cardHtml } from '../src/index.ts';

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

describe('MCP Apps host matrix (Claude narrow & ChatGPT wide, light & dark)', () => {
  const hostProfiles = Object.keys(HOST_PROFILES) as HostProfileName[];
  const themes = ['light', 'dark'] as const;

  const scenarios: Array<{
    id: string;
    waitForText: string;
    toolResult: Parameters<CardHost['render']>[0]['toolResult'];
  }> = [
    {
      id: 'calendar-events',
      waitForText: 'Quarterly planning',
      toolResult: calendar([
        event('e1', 'Quarterly planning with engineering and design', 9, {
          location: 'Conference Room 4B',
          account: kai.email,
          account_id: 'c1',
          calendar: { id: 'primary', name: 'Work', color: '#2f5f7c' },
        }),
        event('e2', 'Dentist appointment', 13, {
          account: noor.email,
          account_id: 'c2',
          calendar: { id: 'personal', name: 'Personal', color: null },
        }),
      ]),
    },
    {
      id: 'calendar-busy-times',
      waitForText: 'Busy',
      toolResult: calendar([
        {
          id: 'b1',
          title: null,
          time: at('2026-10-18T09:00:00.000Z', '2026-10-18T10:00:00.000Z'),
          status: 'confirmed',
        },
        {
          id: 'b2',
          title: null,
          time: at('2026-10-18T14:00:00.000Z', '2026-10-18T15:30:00.000Z'),
          status: 'confirmed',
        },
      ]),
    },
    {
      id: 'email-search',
      waitForText: 'Quarterly invoice attached',
      toolResult: emails([
        message({
          id: 'm1',
          subject: 'Quarterly invoice attached',
          snippet: 'Please review the attached PDF before Friday.',
          attachments: [
            { filename: 'invoice-q4.pdf', media_type: 'application/pdf', size_bytes: 14320 },
          ],
        }),
        message({
          id: 'm2',
          subject: 'Project kickoff notes',
          snippet: 'Agenda and action items from this morning.',
        }),
      ]),
    },
    {
      id: 'calendar-write-receipt',
      waitForText: 'Focus block',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'succeeded',
          owner,
          data: {
            status: 'created',
            event_id: 'evt-1',
            written: {
              id: 'evt-1',
              title: 'Focus block',
              location: 'Room 4B',
              time: at('2026-10-18T15:00:00.000Z', '2026-10-18T15:30:00.000Z'),
            },
          },
          view: { kind: 'calendar.create_event' },
        },
      },
    },
    {
      id: 'tasks-list',
      waitForText: 'Prepare Q4 review slides',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'succeeded',
          owner,
          data: {
            records: [
              {
                id: 't1',
                title: 'Prepare Q4 review slides',
                due: '2026-10-20',
                project: 'Work',
              },
              {
                id: 't2',
                title: 'Book flights',
                due: null,
                project: 'Personal',
              },
            ],
            next_cursor: null,
          },
          view: { kind: 'tasks.list' },
        },
      },
    },
    {
      id: 'documents-search',
      waitForText: 'Architecture notes',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'succeeded',
          owner,
          data: {
            records: [
              {
                id: 'doc-1',
                title: 'Architecture notes',
                url: 'https://docs.example.com/document/d/doc-1',
                updated_at: '2026-10-18T08:30:00Z',
              },
            ],
            next_cursor: null,
          },
          view: { kind: 'documents.search' },
        },
      },
    },
    {
      id: 'waiting-permission',
      waitForText: 'Waiting for',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'waiting',
          stage: 'permission',
          terminal: false,
          owner,
          request_id: 'req-wait-1',
          message: 'Waiting for the owner to approve this request.',
        },
      },
    },
    {
      id: 'declined-request',
      waitForText: 'declined',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'declined',
          terminal: true,
          owner,
          request_id: 'req-dec-1',
          message: 'The owner declined this request.',
        },
      },
    },
    {
      id: 'custom-connector-fields',
      waitForText: 'embassy-app-check',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'succeeded',
          owner,
          data: {
            records: [{ id: 'embassy-app-check', name: 'embassy-app-check', key_sent: true }],
            next_cursor: null,
          },
          view: { kind: 'custom.echo' },
        },
        _meta: {
          'ai.embassys/presentation': {
            capability: {
              id: 'custom.echo',
              kind: 'custom.echo',
              title: 'Echo',
              effect: 'read',
              renderer: 'fields',
              present: {},
            },
            kind: {
              id: 'custom.echo',
              display_name: 'Echo',
              symbol: 'file',
              noun: { one: 'result', other: 'results' },
              fields: { name: 'Name', key_sent: 'Key sent' },
            },
            connectors: {},
          },
        },
      },
    },
  ];

  for (const scenario of scenarios) {
    test(`${scenario.id} renders cleanly across host viewports and themes`, async () => {
      for (const profile of hostProfiles) {
        for (const theme of themes) {
          const card = await host.render({
            html: CARD_HTML,
            profile,
            theme,
            toolResult: scenario.toolResult,
            waitForText: scenario.waitForText,
          });
          assertHealthyCard(card, `${scenario.id} (${profile}, ${theme})`);
          expect(card.text.toLowerCase()).toContain(scenario.waitForText.toLowerCase());
        }
      }
    }, 60_000);
  }

  test('waiting card polls via serverTools bridge and transitions to succeeded cleanly', async () => {
    let polls = 0;
    const card = await host.render({
      html: CARD_HTML,
      profile: 'claude-inline',
      theme: 'dark',
      toolResult: {
        content: [],
        structuredContent: {
          status: 'waiting',
          stage: 'approval',
          terminal: false,
          owner,
          request_id: 'req-live-1',
          next_poll_seconds: 0.05,
          message: 'Waiting for owner approval.',
        },
      },
      callTool: async () => {
        polls += 1;
        return calendar([event('e-live', 'Approved team sync', 10, {})]);
      },
      waitForText: 'Approved team sync',
    });
    expect(polls).toBeGreaterThanOrEqual(1);
    assertHealthyCard(card, 'waiting-to-succeeded (claude-inline, dark)');
    expect(card.text).toContain('Approved team sync');
  }, 30_000);

  test('long text wordmark truncates in the footer without horizontal overflow', async () => {
    const longBrand = 'embassy-long-hostname-example.my-organization.workers.dev';
    const html = cardHtml(longBrand);
    for (const profile of hostProfiles) {
      for (const theme of themes) {
        const card = await host.render({
          html,
          profile,
          theme,
          toolResult: {
            content: [],
            structuredContent: {
              status: 'succeeded',
              owner,
              data: {
                records: [{ id: 't-brand', title: 'Review long-hostname footer layout' }],
                next_cursor: null,
              },
              view: { kind: 'tasks.list' },
            },
          },
          waitForText: 'Review long-hostname footer layout',
        });
        assertHealthyCard(card, `long-wordmark (${profile}, ${theme})`);
        expect(card.text).toContain(longBrand);
      }
    }
  }, 60_000);
});
