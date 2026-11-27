// An email's links in the web app, drawn as the MCP card draws them (D241):
// a Markdown link as its words, a bare address shortened, the whole address
// as the title, a new tab with no referrer, and only http, https and mailto.
import './catalog';
import assert from 'node:assert/strict';
import { people } from '@embassys/people';
import { createElement } from 'react';
// The browser build: the Node one needs require("stream"), which an ESM bundle cannot.
import { renderToStaticMarkup } from 'react-dom/server.browser';
import { test } from 'vite-plus/test';
import { ActionContent, RecordCard } from '../app/pages/Records';
import { Linked } from '../app/ui/Linked';

const { kai, noor } = people;
const tracking =
  'https://click.example.com/ls/click?upn=u001.Qm9ndXMtdHJhY2tpbmctdG9rZW4&utm_source=news';
const body = `Read [our new report](${tracking}) or https://example.com/news/2026/plan?ref=mail.\nQuestions: ${noor.email}\nNot links: javascript:alert(1) [Pay](javascript:alert(1)) [bank.example.com](https://elsewhere.example.net/login)`;
const anchors = (html: string) =>
  [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({ attrs: m[1]!, text: m[2]! }));
const amp = (value: string) => value.replace(/&/g, '&amp;');

test("an email's links show their words or a short address, titled with the whole one", () => {
  const html = renderToStaticMarkup(
    createElement(RecordCard, {
      kind: 'email',
      record: {
        from: kai.email,
        subject: 'This week',
        received_at: '2026-11-17T09:00:00Z',
        body_text: body,
      },
    }),
  );
  const links = anchors(html);
  assert.deepEqual(
    links.map((a) => a.text),
    ['our new report', 'example.com/news/…', noor.email, 'elsewhere.example.net/login'],
  );
  assert.match(links[0]!.attrs, new RegExp(`href="${amp(tracking).replace(/[?.]/g, '\\$&')}"`));
  assert.match(links[0]!.attrs, new RegExp(`title="${amp(tracking).replace(/[?.]/g, '\\$&')}"`));
  for (const a of links) {
    assert.match(a.attrs, /target="_blank"/);
    assert.match(a.attrs, /rel="noopener noreferrer"/);
  }
  assert.match(links[1]!.attrs, /title="https:\/\/example\.com\/news\/2026\/plan\?ref=mail"/);
  assert.match(links[2]!.attrs, new RegExp(`href="mailto:${noor.email}"`));
  // The long address and the Markdown are not shown; nothing unsafe is a link.
  const shown = html.replace(/<a\b[^>]*>/g, '').replace(/<details[\s\S]*<\/details>/g, '');
  assert.ok(!shown.includes('click.example.com'), 'no long address shown');
  assert.ok(!shown.includes('](https'), 'no Markdown shown');
  assert.ok(!html.includes('href="javascript:'));
});

test("an event's notes and a document's text link the same way", () => {
  const event = renderToStaticMarkup(
    createElement(RecordCard, {
      kind: 'event',
      record: {
        title: 'Review',
        time: {
          kind: 'timed',
          start: '2026-11-18T09:00:00Z',
          end: '2026-11-18T10:00:00Z',
          timezone: 'UTC',
        },
        description: `Agenda: [the doc](https://example.com/d/1)`,
      },
    }),
  );
  assert.deepEqual(
    anchors(event).map((a) => a.text),
    ['the doc'],
  );
  const doc = renderToStaticMarkup(
    createElement(RecordCard, {
      kind: 'document',
      record: { title: 'Plan', body_text: 'See https://example.com/a/b' },
    }),
  );
  assert.deepEqual(
    anchors(doc).map((a) => a.text),
    ['example.com/a/…'],
  );
});

test('an email an agent asks to send is shown exactly as written, every address in full', () => {
  const html = renderToStaticMarkup(
    createElement(ActionContent, {
      content: {
        to: noor.email,
        subject: 'Hi',
        body: `Pay [here](${tracking})`,
        body_text: `Pay [here](${tracking})`,
      },
      bindings: {},
      template: 'email.send@1',
    }),
  );
  assert.deepEqual(anchors(html), []);
  assert.ok(html.includes(`[here](${amp(tracking)})`));
});

test('Linked draws text without links as it is', () => {
  assert.equal(
    renderToStaticMarkup(createElement(Linked, { text: 'Lunch at 12 <b>' })),
    'Lunch at 12 &lt;b&gt;',
  );
});
