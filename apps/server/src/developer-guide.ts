/**
 * The open guide to writing a custom connector (D221), at `/developers/guide`
 * for anyone to read, signed in or not: what the portal's form asks for, and
 * how to write the rule template, field by field, with a whole example. It
 * is the server's own page, so every server has it, and the portal links to it.
 */
import type { Brand } from '@embassys/contracts';
import { escape, layout, type Page } from './pages.ts';

/** A YAML example, escaped. */
const code = (text: string) => `<pre class="guide-code"><code>${escape(text.trim())}</code></pre>`;

/** The guide's examples, which the tests compile. */
export const EXAMPLE = `
tools:
  - name: list_tasks
    title: List tasks
    description: Lists the open tasks in one project, a page at a time.
    effect: read
    call: tasks.list_tasks
    input:
      project_id: { type: string, maxLength: 64, description: The project's id }
      cursor: { type: string, maxLength: 200, optional: true, description: The next page }
    with: { project_id: input.project_id, cursor: input.cursor }
    items: response.results.filter(t, !t.done)
    page: { input: cursor, next: response.next_cursor }
    output:
      record: embassy:task@1
      map:
        id: item.id
        title: item.content
        description: "item.description == '' ? null : dyn(item.description)"
        project: 'null'
        due: 'item.due == null ? null : dyn(item.due.date)'
        due_text: 'null'
        priority: 5 - item.priority
        labels: item.labels
        url: "'https://acme.example/task/' + encode(item.id)"
        created_at: item.created_at
    release: ['true']

  - name: add_task
    title: Add a task
    description: Adds a task to the owner's inbox.
    effect: write
    call: tasks.create_task
    input:
      title: { type: string, maxLength: 500, description: What the task is }
    preview: [{ label: Task, value: input.title }]
    with: { body: { content: input.title } }
    output:
      record: { id: { type: string, maxLength: 64 } }
      map: { id: response.id }
`;

export const LIMITS = `
tools:
  - name: list_messages
    title: List messages
    description: Lists the messages in one channel since a day.
    effect: read
    call: chat.list_messages
    input:
      channel: { type: string, maxLength: 64, description: The channel's id }
      since: { type: string, format: date, description: The first day }
    limits:
      channels: { type: id_set, label: In these channels, options: channels }
      days: { type: date_range, label: Between these days }
    guard:
      - input.channel in limits.channels.map(c, c.value)
    with: { channel: input.channel, oldest: input.since }
    items: response.messages
    output:
      record:
        id: { type: string, maxLength: 64 }
        text: { type: string, maxLength: 4000, untrusted: true }
        sent_at: { type: string, format: date-time }
      map: { id: item.ts, text: item.text, sent_at: iso(item.ts) }
    release:
      - record.sent_at >= limits.days.from
options:
  channels:
    call: chat.list_channels
    items: response.channels
    value: item.id
    label: item.name
`;

/** One section of the guide, a card of its own. */
const part = (id: string, title: string, body: string) =>
  `<section class="card" id="${id}"><h2>${escape(title)}</h2>${body}</section>`;

const GUIDE_CSS = `
.guide-code { margin: 10px 0 14px; padding: 14px 16px; border-radius: 12px; background: var(--soft); overflow: auto; font: 13px/1.5 ui-monospace, "SF Mono", Menlo, monospace; white-space: pre; }
.pages .guide-table { width: 100%; border-collapse: collapse; margin: 6px 0 14px; font-size: 14px; }
.pages .guide-table th, .pages .guide-table td { text-align: left; vertical-align: top; padding: 8px 10px 8px 0; border-top: 1px solid var(--line); }
.pages .guide-table th { white-space: nowrap; font-weight: 600; }
.pages .guide-toc { columns: 2; margin: 0; }
.pages .guide-toc li { padding: 2px 0; }
@media (max-width: 640px) { .pages .guide-toc { columns: 1; } }
`;

/** A table of a part's fields: each name, and what it is. */
const fields = (rows: [string, string][]) =>
  `<table class="guide-table"><tbody>${rows
    .map(([name, what]) => `<tr><th><code>${escape(name)}</code></th><td>${what}</td></tr>`)
    .join('')}</tbody></table>`;

export function developerGuide(brand: Brand, publicUrl: string): Page {
  const portal = `${publicUrl}/app/developers`;
  const body = [
    `<section class="card"><h1>Write a connector</h1>
<p>A connector lets your agents use a service of your own through ${escape(brand.name)}: you describe how its accounts sign in, which of its API’s operations it may call, and the tools your agents get. Nothing is coded; the server checks what you give it and runs every call itself, with your account’s token sealed where no agent sees it.</p>
<p>You make one in the <a href="${escape(portal)}">developer portal</a> (Custom connectors in the app). Only you see, connect and use a connector you make; nobody else on the server sees it.</p>
<ol class="guide-toc">
<li><a href="#before">Before you start</a></li>
<li><a href="#name">Name and title</a></li>
<li><a href="#sign-in">Sign-in</a></li>
<li><a href="#apis">APIs</a></li>
<li><a href="#rules">The rule template</a></li>
<li><a href="#tools">A tool, field by field</a></li>
<li><a href="#records">Records</a></li>
<li><a href="#limits">Limits, guards and release checks</a></li>
<li><a href="#expressions">Expressions</a></li>
<li><a href="#saving">Saving and using it</a></li>
</ol></section>`,
    part(
      'before',
      'Before you start',
      `<ul class="plain">
<li>A <b>username</b> on this server: your connectors are named after it.</li>
<li>The service’s <b>OpenAPI 3.0 or 3.1 document</b>, at an https address or as a file to paste.</li>
<li>Either an <b>OAuth 2 app</b> at the service (authorization code), with its client ID and secret, where you register the connector’s redirect address, which the form shows as soon as you name the connector; or, for a service without one, an <b>API key</b> or token you made there, to connect your account with.</li>
</ul>`,
    ),
    part(
      'name',
      'Name and title',
      `<p>The name comes after your username: <code>@olive/tasks</code>. Use 2 to 39 lowercase letters, digits and hyphens, starting with a letter. It cannot be one of this server’s own services (such as gmail or google) and cannot be changed later, because the redirect address and the tools’ names are made from it. Each of your connectors has its own name.</p>
<p>The title is what people see: <i>Acme Tasks</i>.</p>`,
    ),
    part(
      'sign-in',
      'Sign-in',
      `<p>Accounts connect in one of two ways: <b>OAuth 2</b>, the provider’s own sign-in page, or an <b>API key</b>, a key or token each account’s owner makes at the provider and types in. Choose OAuth 2 when the service has it.</p>
<h3>OAuth 2</h3>
<p>The authorization code, with PKCE. The form asks for:</p>
${fields([
  ['Redirect address', 'Shown by the form: register it with the provider’s app exactly as shown.'],
  [
    'Authorize address',
    'Where the provider asks the person to sign in and consent, https. A query of its own, such as Notion’s <code>?owner=user</code>, is sent with every sign-in; never one of OAuth’s own parameters, which the server sends.',
  ],
  ['Token address', 'Where the server trades the code for tokens, https.'],
  ['Scopes', 'What to ask the provider for, separated by spaces.'],
  [
    'Client authentication',
    'How the client signs in to the token address: HTTP Basic (most providers), or the client ID and secret in the form’s body.',
  ],
  [
    'Client ID and secret',
    'The provider app’s. The secret is sealed on the server and never shown again.',
  ],
  [
    'Who the account is',
    'One call that says who signed in: an operation (<code>tasks.get_user</code>), and expressions for its stable ID (<code>response.id</code>) and the name people see (<code>response.email</code>).',
  ],
])}
<h3>API key</h3>
<p>For a service with no OAuth for apps like this one, such as Cloudflare. The form asks for:</p>
${fields([
  ['What the key is called', 'As its owner sees it: <i>Cloudflare API token</i>.'],
  ['How to make one', 'Shown where its owner types it in.'],
  [
    'Sent in',
    "A header or the query, its name (<code>Authorization</code>) and its value, an expression of <code>key</code>: <code>'Bearer ' + key</code>. Never a header the server sets itself.",
  ],
  ['Who the account is', 'As for OAuth 2, called with the key.'],
])}
<p>A key reaches what its owner gave it at the provider, and no more. To give your agents one Cloudflare domain only, make a token whose <i>Zone Resources</i> include that one zone.</p>`,
    ),
    part(
      'apis',
      'APIs',
      `<p>Each API has a short name (<code>tasks</code>) and its OpenAPI document. Tools call an operation as <code>&lt;api&gt;.&lt;operationId&gt;</code>, such as <code>tasks.list_tasks</code>. The document is pinned when you save, by its SHA-256, and only the operations the tools and the sign-in call are kept; nothing else in it can be called. Calls go only to the document’s own https servers, never to a private address.</p>
<p>Up to five APIs. A document can be at most 32 MB.</p>
<p>Under <i>Headers and operations that only read</i>, an API can also have:</p>
${fields([
  [
    'Headers every call sends',
    'One <code>Name: value</code> a line, such as <code>Notion-Version: 2022-06-28</code>, sent on every call to it, the sign-in’s call too. A header the document says an operation requires is given by it, and no tool sets it.',
  ],
  [
    'Operations that only read',
    'A read tool, a picker and the call that names the account call a GET. An operation that is not a GET but changes nothing, such as Notion’s search, a POST, can be named here so read tools may call it. You vouch for it: the server takes your word that it changes nothing.',
  ],
])}`,
    ),
    part(
      'rules',
      'The rule template',
      `<p>The rule template is YAML with the connector’s <code>tools</code> and, when a limit picks from a list, its <code>options</code>. Every tool makes exactly one call. This one lists and adds tasks:</p>
${code(EXAMPLE)}
<p>Problems are shown at their line of the template, such as <i>Rule template, line 6: tasks.list_task is not an operation in tasks’s document</i>.</p>`,
    ),
    part(
      'tools',
      'A tool, field by field',
      `${fields([
        ['name', 'Its name: lowercase letters, digits and <code>_</code>, 3 to 48 long.'],
        ['title', 'What an approval shows: <i>List tasks</i>.'],
        ['description', 'What agents read to choose it, 20 to 1,000 characters.'],
        [
          'effect',
          '<code>read</code> (it only reads, and calls a GET) or <code>write</code> (it changes something).',
        ],
        ['call', 'The one operation it calls: <code>&lt;api&gt;.&lt;operationId&gt;</code>.'],
        [
          'input',
          'What the agent passes. Each input has a <code>type</code> (string, integer, number, boolean, array, object) and a <code>description</code>; a free string a <code>maxLength</code>, an array <code>items</code> and a <code>maxItems</code>. <code>optional: true</code> makes it optional; <code>format</code> is email, date, date-time, uri or id; <code>from: tasks.list_tasks.project_id</code> copies a parameter’s type and description from the document.',
        ],
        [
          'with',
          'The call’s parameters by their OpenAPI names, each an expression (<code>input.project_id</code>); <code>body</code> is its JSON body. A value that comes out null is left out.',
        ],
        [
          'items',
          'For a read: where the records are in the answer (<code>response.results</code>), at most 500.',
        ],
        [
          'page',
          'For a read that pages: the input that carries the next-page token, and where the next token is (<code>response.next_cursor</code>).',
        ],
        ['output', 'The records it gives: see <a href="#records">Records</a>.'],
        [
          'release',
          "For a read: checks every record must pass before it leaves. <code>['true']</code> releases them all.",
        ],
        [
          'preview',
          'For a write: the lines the owner sees before it runs, each a label and an expression.',
        ],
        [
          'limits, guard',
          'The conditions a permission fills in: see <a href="#limits">Limits</a>.',
        ],
      ])}
<p>Inputs named <code>account</code>, <code>target</code> or <code>purpose</code> are the server’s own. A header the server sets (<code>Authorization</code>, <code>Cookie</code>, <code>Host</code>) cannot be a parameter: the token is added by the server.</p>`,
    ),
    part(
      'records',
      'Records',
      `<p><code>output.record</code> is either a shared kind, so approvals and the apps show the records as they show the built-in services’ (<code>embassy:task@1</code>, <code>embassy:email@1</code>, <code>embassy:calendar@1</code>, <code>embassy:document@1</code>, <code>embassy:location@1</code>), or the record’s own fields, each typed as an input is.</p>
<p><code>output.map</code> gives every field of the record an expression over <code>item</code> (one entry of <code>items</code>) or <code>response</code>. A field the provider left out reads as null. A record that does not fit its fields is refused, so a field that may be missing is mapped as <code>item.x == null ? null : dyn(item.x)</code>.</p>
<p>Mark provider text an agent should read as data, never as instructions, with <code>untrusted: true</code>.</p>`,
    ),
    part(
      'limits',
      'Limits, guards and release checks',
      `<p>Limits are what an owner sets when they let someone else’s agent use a tool: <i>only these channels</i>, <i>only these days</i>. A tool names its limits, a <code>guard</code> checks the inputs against them before the call, and <code>release</code> checks every record before it leaves.</p>
${fields([
  ['email_set, domain_set', 'Addresses, or domains, the owner allows.'],
  [
    'date, date_range',
    'A day, or a range of days (<code>limits.days.from</code>, <code>.to</code>).',
  ],
  ['id_set', 'Things the owner picks from a list, which a picker in <code>options</code> fetches.'],
  ['number_max', 'A largest number, such as how many records.'],
  ['parts', 'Record fields an owner can leave out (<code>of: [body, attachments]</code>).'],
])}
${code(LIMITS)}
<p>A guard that does not hold refuses the call before anything is sent. In this version a connector runs only on its maker’s own accounts, so limits are checked when you save but not yet filled in.</p>`,
    ),
    part(
      'expressions',
      'Expressions',
      `<p>Every expression is <a href="https://cel.dev">CEL</a>, checked for its types when you save. Each place sees only its own names:</p>
${fields([
  ['guard, with', '<code>input</code>, <code>limits</code>'],
  ['items, page.next', '<code>response</code>, <code>input</code>'],
  ['output.map', '<code>item</code>, <code>response</code>, <code>input</code>'],
  ['release', '<code>record</code>, <code>input</code>, <code>limits</code>'],
  ['preview', '<code>input</code>'],
  ['options (pickers)', '<code>response</code>, <code>item</code>'],
  ['Who the account is', '<code>response</code>'],
])}
<p>No expression can see the token. Built-in functions: <code>lower</code>, <code>join</code>, <code>host</code>, <code>encode</code> (a URL path segment), <code>iso</code>, <code>epoch_s</code>, <code>epoch_ms</code> (times as ISO text, seconds or milliseconds), <code>address</code>, <code>base64url</code> and <code>mime_message</code>.</p>
<ul class="plain">
<li>Whole JSON numbers are integers: <code>input.limit + 1</code> works; make one a <code>double()</code> before arithmetic with decimals.</li>
<li>Both sides of <code>?:</code> have one type: wrap the side that is not null in <code>dyn()</code>.</li>
<li>At most two list macros (<code>filter</code>, <code>map</code>, <code>exists</code>…) in an expression, and no <code>matches()</code>.</li>
</ul>`,
    ),
    part(
      'saving',
      'Saving and using it',
      `<p><b>Check</b> runs every check and stores nothing. <b>Save</b> runs the same checks and keeps the connector:</p>
<ol>
<li>the name: yours, free, and not one of the server’s own services;</li>
<li>each API’s document: fetched or pasted, a valid OpenAPI 3 document, with every operation the tools call;</li>
<li>the rule template: its shape, every call and parameter against the document, and every expression’s types.</li>
</ol>
<p>Then connect your account on its page, as you connect any other: for OAuth 2 it sends you to the provider with your client, and for an API key it takes your key. That is what tries the sign-in; one that does not work connects nothing and says why. In the iPhone, Android and Mac apps, the portal is under <b>Add a connector → Custom connector</b>. Then ask your agent: it finds the tools with <code>find_actions</code>, reads them with <code>get_action</code> and runs them with <code>run_action</code>, under your own permission.</p>
<p>Saving again makes a new version; the connector serves the newest.</p>`,
    ),
  ].join('');
  const page = layout('Write a connector', body, '', brand, { wide: true, cards: true });
  return { ...page, html: page.html.replace('</style>', `${GUIDE_CSS}</style>`) };
}
