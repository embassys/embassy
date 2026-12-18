/**
 * The on-demand end-to-end run. For each provider target it deploys a
 * throwaway server, walks the matrix in `matrix.ts`, removes everything, and
 * writes a report to `test-results/live/<run>/`.
 *
 *   pnpm --filter @embassys/live live --target local
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live live --target cloudflare
 *
 * Settings come from the environment (see `.env.live.example`); anything
 * missing is skipped and named in the report. Exits non-zero when a cell fails.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  assertHealthyCard,
  HOST_PROFILES,
  openCardHost,
  type CardHost,
  type HostProfileName,
} from '@embassys/card-host';
import { google as googleConnector } from '@embassys/connector-google';
import { microsoft as microsoftConnector } from '@embassys/connector-microsoft';
import { todoist as todoistConnector } from '@embassys/connector-todoist';
import { Keyring, tokenContext, Vault } from '@embassys/core';
import {
  fetchWithEdgeRetry,
  smoke,
  type SmokeResult,
  type SmokeSignIn,
} from '@embassys/server/testing';
import type { SettingsStore } from '@embassys/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Agent } from './agents/agent.ts';
import { systemPrompt } from './agents/agent.ts';
import { claudeAgent } from './agents/claude.ts';
import { claudeCodeAgent } from './agents/claude-code.ts';
import { codexAgent } from './agents/codex.ts';
import { openaiAgent } from './agents/openai.ts';
import { customConnectorFlow } from './custom.ts';
import { agentCases, seedEventsFor, type AgentCase } from './cases.ts';
import { readEnv, type LiveEnv } from './env.ts';
import { runTwoServerFederationCheck } from './federation.ts';
import {
  acquireGoogleTokens,
  deleteEvent,
  deleteFile,
  getEvent,
  googleProblems,
  seedEvents,
  type GoogleTokens,
} from './google.ts';
import { makeLiveRunId, reapCloudflareLeftovers, reapProviderLeftovers } from './janitor.ts';
import {
  agentClients,
  features,
  plannedCells,
  providers,
  type Cell,
  type CellStatus,
  type ClientId,
  type FeatureId,
  type ProviderId,
} from './matrix.ts';
import {
  addEvent as addOutlookEvent,
  deleteEvent as deleteOutlookEvent,
  getEvent as getOutlookEvent,
  earlierAttachmentSubject,
  inboxCount,
  MARKER as OUTLOOK_MARKER,
  refreshMicrosoft,
  removeLeftoverEvents as removeOutlookLeftovers,
  sendToSelf,
  type MicrosoftTokens,
} from './microsoft.ts';
import { formatParityReport, type ParityReport } from '@embassys/mock-provider';
import { assertCalendarCardText, type CalendarCardRecord } from './calendar-card.ts';
import { callOwnWrite, isTransientProviderOutage } from './own-write.ts';
import {
  verifyEchoMockParity,
  verifyGoogleMockParity,
  verifyMicrosoftMockParity,
  verifyTodoistMockParity,
} from './parity.ts';
import { writeReport } from './report.ts';
import { score, summarize, type Scored } from './score.ts';
import { cloudflareTarget, localTarget } from './targets/cloudflare.ts';
import { REPO, run, type Deployment, type Target } from './targets/target.ts';
import {
  createTodoistTokenStore,
  refreshAndPersistTodoist,
  type TodoistRefreshResult,
} from './token-store.ts';

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: 'local' },
    runs: { type: 'string' },
    'skip-agents': { type: 'boolean', default: false },
    'no-reap': { type: 'boolean', default: false },
  },
});

const env: LiveEnv = readEnv();
const runs = values.runs ? Number(values.runs) : env.runs;
const now = new Date();
const runId = makeLiveRunId(now);
const outDir = join(
  REPO,
  'test-results/live',
  `${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${runId}`,
);
const cells = plannedCells();
const scored: Scored[] = [];
const notes: string[] = [];

const log = (line: string) => console.log(`  ${line}`);

function mark(
  provider: ProviderId,
  feature: FeatureId,
  client: ClientId,
  status: CellStatus,
  detail: string,
) {
  const cell = cells.find(
    (c) => c.provider === provider && c.feature === feature && c.client === client,
  );
  if (!cell) throw new Error(`no matrix cell ${provider}/${feature}/${client}`);
  cell.status = status;
  cell.detail = detail;
  console.log(
    `${status === 'pass' ? '✓' : status === 'fail' ? '✗' : '–'} ${feature} · ${client}: ${detail}`,
  );
}

/** Runs a check; a thrown error marks the cell failed instead of stopping the run. */
async function check(
  provider: ProviderId,
  feature: FeatureId,
  client: ClientId,
  body: () => Promise<string>,
): Promise<boolean> {
  try {
    mark(provider, feature, client, 'pass', await body());
    return true;
  } catch (error) {
    mark(provider, feature, client, 'fail', error instanceof Error ? error.message : String(error));
    return false;
  }
}

function skipRemaining(provider: ProviderId, detail: string) {
  for (const cell of cells) {
    if (cell.provider === provider && cell.status === 'skip' && cell.detail === 'not run') {
      cell.detail = detail;
    }
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function targetFor(id: ProviderId): Target {
  if (id === 'local') return localTarget();
  if (id === 'cloudflare') return cloudflareTarget(env.cloudflareAuth);
  throw new Error(`no live target for ${id} yet`);
}

function randomSecret(): string {
  return Vault.generateKey() + Vault.generateKey();
}

/**
 * The deployed server's vault, from its deploy secret and the wrapped data key
 * in its database, so the runner can seal tokens the way the server does.
 */
async function vaultOf(deployment: Deployment, secret: string): Promise<Vault> {
  const read = async (key: string) => {
    const rows = await deployment.query(
      `select value from settings where key = '${key.replace(/'/g, "''")}'`,
    );
    return typeof rows[0]?.value === 'string' ? rows[0].value : null;
  };
  // Read-only: the server made the data key at setup.
  const settings: SettingsStore = {
    get: read,
    create: async () => false,
    swap: async () => false,
    put: async () => {
      throw new Error('read-only');
    },
  };
  return (await Keyring.open({ secret, settings })).vault;
}

async function mcpClient(mcpUrl: string, accessToken: string): Promise<Client> {
  const client = new Client({ name: 'embassy-live', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      fetch: (input, init) => fetchWithEdgeRetry(input, init),
    }),
  );
  return client;
}

interface ToolAndView {
  html: string;
  csp: Record<string, string[]> | undefined;
  input: Record<string, unknown>;
  result: Awaited<ReturnType<Client['callTool']>>;
}

async function callToolWithView(
  mcpUrl: string,
  accessToken: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<ToolAndView> {
  const client = await mcpClient(mcpUrl, accessToken);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === toolName);
    assert(tool, `${toolName} is not listed`);
    const uri = (tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri;
    assert(uri, `${toolName} names no card`);
    const view = (await client.readResource({ uri })).contents[0] as {
      text?: string;
      _meta?: { ui?: { csp?: Record<string, string[]> } };
    };
    assert(view?.text, 'the card resource is empty');
    let result = await client.callTool({ name: toolName, arguments: input });
    for (let attempt = 0; attempt < 2 && isTransientProviderOutage(result); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      result = await client.callTool({ name: toolName, arguments: input });
    }
    return { html: view.text, csp: view._meta?.ui?.csp, input, result };
  } finally {
    await client.close();
  }
}

async function readCalendarWithView(
  mcpUrl: string,
  accessToken: string,
  input: Record<string, unknown>,
): Promise<ToolAndView> {
  return callToolWithView(mcpUrl, accessToken, 'read_calendar', input);
}

/**
 * Renders a card across both simulated MCP Apps host profiles (`claude-inline` 420px
 * and `chatgpt-inline` 680px) in light and dark mode, asserting zero console errors,
 * zero CSP violations, and zero horizontal/vertical overflow. With `server`, the card's
 * own tool calls go to the server, as a host forwards them.
 */
async function renderBoth(
  host: CardHost,
  view: ToolAndView,
  name: string,
  expect: (text: string) => void,
  server?: { mcpUrl: string; accessToken: string; waitForText?: string },
): Promise<string> {
  type Result = Parameters<CardHost['render']>[0]['toolResult'];
  const summary: string[] = [];
  const client = server && (await mcpClient(server.mcpUrl, server.accessToken));
  const profiles = Object.keys(HOST_PROFILES) as HostProfileName[];
  try {
    for (const profile of profiles) {
      for (const theme of ['light', 'dark'] as const) {
        const card = await host.render({
          html: view.html,
          csp: view.csp,
          toolInput: view.input,
          toolResult: view.result as Result,
          profile,
          theme,
          ...(client && {
            callTool: async (params) => (await client.callTool(params)) as Result,
            waitForText: server.waitForText,
          }),
        });
        await mkdir(join(outDir, 'cards'), { recursive: true });
        await writeFile(join(outDir, 'cards', `${name}-${profile}-${theme}.png`), card.screenshot);
        assertHealthyCard(card, `${name} (${profile}, ${theme})`);
        expect(card.text);
        summary.push(`${profile}/${theme} ${card.layout.reportedHeight}px`);
      }
    }
  } finally {
    await client?.close();
  }
  return `rendered across hosts (${summary.join(', ')}); screenshots in cards/${name}-*.png`;
}

async function runAgents(
  provider: ProviderId,
  agents: Agent[],
  cases: AgentCase[],
  deployment: Deployment,
  mcpUrl: string,
  accessToken: string,
): Promise<void> {
  for (const agent of agents) {
    const results: Scored[] = [];
    for (const testCase of cases) {
      const attempts = await Promise.all(
        Array.from({ length: runs }, () =>
          agent.ask({
            question: testCase.question,
            mcpUrl,
            accessToken,
            system: systemPrompt(now),
          }),
        ),
      );
      for (const transcript of attempts) results.push(score(testCase, transcript, now));
    }
    scored.push(...results);
    for (const feature of new Set(cases.map((c) => c.feature))) {
      const summaries = summarize(
        results.filter((r) => cases.find((c) => c.id === r.caseId)?.feature === feature),
      );
      const failed = summaries.filter((s) => !s.allPassed);
      const detail = summaries
        .map(
          (s) => `${s.caseId} ${s.passed}/${s.valid}${s.invalid ? ` (+${s.invalid} invalid)` : ''}`,
        )
        .join(', ');
      const models = [...new Set(results.map((r) => r.transcript.model))].join(', ');
      mark(provider, feature, agent.id, failed.length ? 'fail' : 'pass', `${models}: ${detail}`);
    }
  }
  void deployment;
}

/** The two-person checks, run when the second Google test account is set. */
const PEOPLE: FeatureId[] = [
  'invite-person',
  'ask-another-person',
  'decline',
  'write-for-another-person',
  'end-access',
];
const MEMBER_EMAIL = 'member@example.com';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function body<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/**
 * Calls a tool the server holds while the other person decides, and decides
 * as that person through the app's API once the request reaches them, the way
 * they would on their Home page. A call still waiting after the decision is
 * followed once by its request_id, as an assistant does.
 */
async function askAndDecide(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  owner: SmokeResult,
  decide: (id: string) => Promise<void>,
): Promise<{ id: string; result: Awaited<ReturnType<Client['callTool']>> }> {
  const call = client.callTool({ name, arguments: args }, { timeout: 150_000 });
  call.catch(() => {});
  let id: string | undefined;
  for (let attempt = 0; attempt < 45 && !id; attempt++) {
    if (attempt) await sleep(1000);
    const pending = await body<{ id: string; purpose?: string }[]>(
      await owner.request('/v1/requests?status=pending'),
      'pending requests',
    );
    id = pending.find((r) => r.purpose === args.purpose)?.id;
  }
  if (!id)
    throw new Error(`no request reached ${owner.owner.email}: ${JSON.stringify(await call)}`);
  await decide(id);
  const result = await call;
  const status = (result.structuredContent as { status?: string } | undefined)?.status;
  if (status !== 'waiting') return { id, result };
  return {
    id,
    result: await client.callTool(
      { name, arguments: { ...args, request_id: id } },
      { timeout: 150_000 },
    ),
  };
}

/** The account a person approves with: their Google connection for this kind of data. */
async function connectionFor(person: SmokeResult, slug: string): Promise<string> {
  const views = await body<{ id: string; connector_slug: string }[]>(
    await person.request('/v1/connections'),
    'connections',
  );
  const view = views.find((v) => v.connector_slug === slug);
  if (!view) throw new Error(`${person.owner.email} has no ${slug} connection`);
  return view.id;
}

/**
 * A second person on the server, as the full end-to-end test does by hand:
 * the admin invites them, they join and let in their own assistant, and each
 * asks for the other's data while the other decides through the app's API.
 */
async function anotherPerson(
  providerId: ProviderId,
  deployment: Deployment,
  secret: string,
  admin: SmokeResult,
  google2: GoogleTokens,
  firstDay: Date,
): Promise<void> {
  let member: SmokeResult | undefined;
  const joined = await check(providerId, 'invite-person', 'protocol', async () => {
    const invite = await body<{ link?: { url: string } }>(
      await admin.request('/v1/admin/invites', { email: MEMBER_EMAIL, role: 'member' }),
      'invite',
    );
    assert(invite.link, `no invite link in ${JSON.stringify(invite)}`);
    const password = randomSecret().slice(0, 24);
    await body(
      await fetchWithEdgeRetry(`${deployment.url}/v1/invites/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: deployment.url },
        body: JSON.stringify({
          token: invite.link.url.split('/').at(-1),
          name: 'Member',
          password,
        }),
      }),
      'accepting the invite',
    );
    member = await smoke({
      base: deployment.url,
      signIn: { email: MEMBER_EMAIL, password },
      log: (step) => log(`member: ${step}`),
    });
    const vault = await vaultOf(deployment, secret);
    const identity = await googleConnector.auth.identify(
      { accessToken: google2.accessToken },
      (input, init) => fetch(input, init),
    );
    const key = { ownerId: member.owner.id, connector: 'google', subject: identity.subject };
    const auth2 = env.google2!;
    await deployment.addConnection({
      ...key,
      label: identity.label,
      scopes: google2.scopes,
      accessToken: await vault.seal(
        auth2.mode === 'oauth' ? 'expired-access-token' : google2.accessToken,
        tokenContext(key, 'access'),
      ),
      refreshToken:
        auth2.mode === 'oauth'
          ? await vault.seal(auth2.refreshToken, tokenContext(key, 'refresh'))
          : null,
      expiresAt: auth2.mode === 'oauth' ? new Date(now.getTime() - 60_000) : google2.expiresAt,
    });
    return `joined by invite, assistant let in, ${identity.label} connected`;
  });
  if (!joined || !member) {
    for (const feature of PEOPLE.slice(1))
      mark(providerId, feature, 'protocol', 'fail', 'not reached: the second person did not join');
    return;
  }
  const other = member;

  // The member's own event, with a place the member will leave out.
  const lunch = {
    key: 'member-lunch',
    title: `Embassy member lunch ${runId}`,
    start: new Date(firstDay.getTime() + 3 * 3600_000),
    end: new Date(firstDay.getTime() + 4 * 3600_000),
    location: `Room ${runId}`,
  };
  await seedEvents(google2.accessToken, runId, [lunch]);
  const window = {
    from: new Date(firstDay.getTime() - 12 * 3600_000).toISOString(),
    to: new Date(firstDay.getTime() + 2 * 24 * 3600_000).toISOString(),
  };
  const until = new Date(now.getTime() + 24 * 3600_000).toISOString();
  const adminClient = await mcpClient(admin.mcpUrl, admin.accessToken);
  const memberClient = await mcpClient(other.mcpUrl, other.accessToken);
  let grant: string | undefined;
  try {
    await check(providerId, 'ask-another-person', 'protocol', async () => {
      const asked = await askAndDecide(
        adminClient,
        'read_calendar',
        {
          target: MEMBER_EMAIL,
          show_titles: true,
          ...window,
          purpose: `Find a time for lunch (${runId})`,
        },
        other,
        async (id) => {
          // Everything but where, as an owner who unticks Where.
          await body(
            await other.request(`/v1/requests/${id}/approve`, {
              guardrails: { before_release: false },
              bindings: { calendars: ['primary'] },
              connection_ids: [await connectionFor(other, 'google_calendar')],
              expiry: { mode: 'until', until },
              returned_fields: ['id', 'title', 'time', 'status', 'description'],
            }),
            'approving',
          );
        },
      );
      grant = asked.id;
      const output = asked.result.structuredContent as
        | { status?: string; data?: { records?: { title: string }[] } }
        | undefined;
      assert(
        !asked.result.isError && output?.status === 'succeeded',
        `read_calendar answered ${JSON.stringify(asked.result.structuredContent ?? asked.result.content)}`,
      );
      assert(
        output.data?.records?.some((e) => e.title === lunch.title),
        `"${lunch.title}" missing from ${JSON.stringify(output.data?.records)}`,
      );
      assert(
        !JSON.stringify(output).includes(lunch.location),
        'the place the member left out was shared',
      );
      return 'waited, the member approved without the place, and the read returned the event without it';
    });

    await check(providerId, 'decline', 'protocol', async () => {
      const args = {
        target: admin.owner.email,
        show_titles: true,
        ...window,
        purpose: `Plan a call (${runId})`,
      };
      const asked = await askAndDecide(memberClient, 'read_calendar', args, admin, async (id) => {
        await body(await admin.request(`/v1/requests/${id}/deny`, {}), 'declining');
      });
      const followed = await memberClient.callTool(
        { name: 'read_calendar', arguments: { ...args, request_id: asked.id } },
        { timeout: 150_000 },
      );
      const status = (followed.structuredContent as { status?: string } | undefined)?.status;
      assert(
        status === 'declined',
        `following answered ${JSON.stringify(followed.structuredContent)}`,
      );
      return 'the admin declined; following the request answers declined';
    });

    await check(providerId, 'write-for-another-person', 'protocol', async () => {
      const start = new Date(firstDay.getTime() + 26 * 3600_000);
      const title = `Embassy coffee for member ${runId}`;
      const asked = await askAndDecide(
        adminClient,
        'write_calendar',
        {
          target: MEMBER_EMAIL,
          from: start.toISOString(),
          to: new Date(start.getTime() + 30 * 60_000).toISOString(),
          title,
          purpose: `Add our coffee (${runId})`,
        },
        other,
        async (id) => {
          await body(
            await other.request(`/v1/requests/${id}/approve`, {
              guardrails: { before_mutation: true },
              bindings: { calendars: ['primary'], send_updates: 'none' },
              connection_ids: [await connectionFor(other, 'google_calendar')],
              expiry: { mode: 'until', until },
            }),
            'approving the write',
          );
        },
      );
      const id = (asked.result.structuredContent as { data?: { event_id?: string } } | undefined)
        ?.data?.event_id;
      assert(
        id,
        `no event id in ${JSON.stringify(asked.result.structuredContent ?? asked.result.content)}`,
      );
      try {
        const stored = await getEvent(google2.accessToken, id);
        assert(stored.summary === title, `Google has "${stored.summary}", not "${title}"`);
      } finally {
        await deleteEvent(google2.accessToken, id);
      }
      return `the member approved; ${id} is in their calendar`;
    });

    await check(providerId, 'end-access', 'protocol', async () => {
      assert(grant, 'no permission to end: ask-another-person failed');
      await body(await other.request(`/v1/grants/${grant}/revoke`, {}), 'ending access');
      const again = await adminClient.callTool(
        {
          name: 'read_calendar',
          arguments: { target: MEMBER_EMAIL, show_titles: true, ...window, request_id: grant },
        },
        { timeout: 150_000 },
      );
      const output = again.structuredContent as
        | { status?: string; data?: { records?: unknown[] } }
        | undefined;
      assert(
        again.isError || (output?.status !== 'succeeded' && !output?.data?.records?.length),
        `the read still ran: ${JSON.stringify(output)}`,
      );
      return 'the member ended it; the next read was refused';
    });
  } finally {
    await adminClient.close();
    await memberClient.close();
  }
}

const OUTLOOK: FeatureId[] = ['outlook-calendar', 'outlook-email', 'outlook-write'];

/**
 * Outlook mail and calendar (D181) on the Microsoft test account: saves the
 * test app's client, seeds the account with an expired access token so the
 * first call refreshes it, then reads, opens an attachment and writes through
 * the MCP tools, checking each against Graph.
 */
async function outlookChecks(
  providerId: ProviderId,
  host: CardHost,
  deployment: Deployment,
  secret: string,
  result: SmokeResult,
  microsoft: MicrosoftTokens,
) {
  const saved = await result.request('/v1/admin/connectors/microsoft', {
    clientId: env.microsoft!.clientId,
    clientSecret: env.microsoft!.clientSecret,
    ...(env.microsoft!.tenant ? { tenant: env.microsoft!.tenant } : {}),
  });
  assert(saved.status === 200, `saving the Microsoft app: ${await saved.text()}`);
  const removed = await removeOutlookLeftovers(microsoft.accessToken, {
    olderThanMs: env.reapMaxAgeMinutes * 60_000,
    excludeRunId: runId,
  });
  if (removed) log(`removed ${removed} Outlook events left by earlier runs`);
  const identity = await microsoftConnector.auth.identify(
    { accessToken: microsoft.accessToken },
    (input, init) => fetch(input, init),
  );
  const account = identity.label;
  const vault = await vaultOf(deployment, secret);
  const key = { ownerId: result.owner.id, connector: 'microsoft', subject: identity.subject };
  await deployment.addConnection({
    ...key,
    label: account,
    scopes: microsoft.scopes,
    accessToken: await vault.seal('expired-access-token', tokenContext(key, 'access')),
    refreshToken: await vault.seal(env.microsoft!.refreshToken, tokenContext(key, 'refresh')),
    expiresAt: new Date(now.getTime() - 60_000),
  });
  log(`connected Outlook ${account}`);
  // `addConnection` writes straight to the DB, bypassing the OAuth callback's `joinOwn`.
  // Add the new Outlook connection to the owner's live own calendar and email permissions.
  const ownerSql = result.owner.id.replace(/'/g, "''");
  const [msRow] = await deployment.query(
    `select id from connections where connector = 'microsoft' and owner_id = '${ownerSql}' limit 1`,
  );
  const msConnId = typeof msRow?.id === 'string' ? msRow.id.replace(/'/g, "''") : '';
  if (msConnId) {
    await deployment.query(
      `update permissions set connection_ids = json_insert(connection_ids, '$[#]', '${msConnId}') where owner_id = '${ownerSql}' and holder_id = '${ownerSql}' and status = 'approved' and capability in ('calendar.events', 'email.search')`,
    );
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const client = await mcpClient(result.mcpUrl, result.accessToken);
    try {
      const answer = await client.callTool({
        name,
        arguments: { target: result.owner.email, ...args },
      });
      assert(!answer.isError, `${name} refused: ${JSON.stringify(answer.content).slice(0, 300)}`);
      return answer.structuredContent as Record<string, unknown> & {
        execution_id?: string;
        data?: { records?: Record<string, unknown>[]; event_id?: string; message_id?: string };
      };
    } finally {
      await client.close();
    }
  };

  await check(providerId, 'outlook-calendar', 'protocol', async () => {
    const title = `${OUTLOOK_MARKER} ${runId}`;
    const start = new Date(Math.ceil(now.getTime() / 3600_000) * 3600_000 + 2 * 86_400_000);
    const id = await addOutlookEvent(microsoft.accessToken, title, start, 30);
    try {
      const window = {
        from: new Date(start.getTime() - 3600_000).toISOString(),
        to: new Date(start.getTime() + 3600_000).toISOString(),
      };
      // Outlook calendarView is briefly eventually consistent right after event creation.
      let titles: unknown[] = [];
      for (let attempt = 0; attempt < 8; attempt++) {
        const read = await call('read_calendar', { show_titles: true, ...window });
        titles = (read.data?.records ?? []).map((e) => e.title);
        if (titles.includes(title)) break;
        await new Promise((done) => setTimeout(done, 1_500));
      }
      assert(titles.includes(title), `"${title}" missing from ${JSON.stringify(titles)}`);
      const busy = await call('read_calendar', { show_titles: false, ...window });
      assert((busy.data?.records ?? []).length >= 1, 'no busy times');
      assert(!JSON.stringify(busy).includes(title), 'busy times show the title');
      const rows = await deployment.query(
        `select expires_at from connections where connector = 'microsoft' and owner_id = '${result.owner.id.replace(/'/g, "''")}'`,
      );
      assert(Number(rows[0]?.expires_at) > now.getTime(), 'the Outlook token was not refreshed');
      return `refreshed the token, read the seeded event, busy times without its title`;
    } finally {
      await deleteOutlookEvent(microsoft.accessToken, id);
    }
  });

  let outlookEmailSubject: string | undefined;
  await check(providerId, 'outlook-email', 'protocol', async () => {
    // An earlier run's message when there is one: each send to itself counts
    // towards Outlook.com locking the account (AADSTS70000).
    const earlier = await earlierAttachmentSubject(microsoft.accessToken);
    const subject = earlier ?? `${OUTLOOK_MARKER} attachment ${runId}`;
    outlookEmailSubject = subject;
    const text = `Attachment check ${subject.split(' ').pop()}`;
    if (!earlier) {
      await sendToSelf(microsoft.accessToken, account, subject, { name: 'check.txt', text });
      // Outlook.com delivers to itself within seconds, sometimes a minute.
      for (let i = 0; i < 24 && (await inboxCount(microsoft.accessToken, subject)) === 0; i++)
        await sleep(5000);
    }
    let found: Awaited<ReturnType<typeof call>> | undefined;
    // Search indexes a new message a little after it lands.
    for (let i = 0; i < 24; i++) {
      found = await call('read_email', { query_search: `subject:"${subject}"`, page_size: 5 });
      if ((found.data?.records ?? []).some((m) => (m.attachments as unknown[]).length)) break;
      await sleep(5000);
    }
    const records = found?.data?.records ?? [];
    const index = records.findIndex((m) => (m.attachments as unknown[]).length);
    assert(index >= 0, `no message with an attachment among ${records.length} found`);
    assert(
      (typeof records[index]!.body_text === 'string' ? records[index]!.body_text : '').includes(
        'the live run sent itself',
      ),
      'the message came without its text',
    );
    const download = await call('get_attachment_download', {
      execution_id: found!.execution_id,
      record_index: index,
      attachment_index: 0,
    });
    const url = String((download as { download_url?: string }).download_url ?? '');
    const [executionId, token] = url.split('#')[1]?.split('/') ?? [];
    assert(executionId && token, `no download link in ${JSON.stringify(download).slice(0, 200)}`);
    const file = await fetchWithEdgeRetry(
      `${deployment.url}/v1/attachment-download/${executionId}`,
      {
        method: 'POST',
        // As the download page's form posts it: same origin, or the server refuses it.
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: deployment.url },
        body: new URLSearchParams({ token }),
      },
    );
    const bytes = await file.text();
    assert(file.ok && bytes === text, `the download gave ${file.status} "${bytes.slice(0, 80)}"`);
    return `found ${earlier ? "an earlier run's" : 'a new'} message by subject, with its text; downloaded its attachment intact`;
  });
  await check(providerId, 'outlook-email', 'card-host', async () => {
    assert(outlookEmailSubject, 'no Outlook attachment message subject');
    const mailView = await callToolWithView(result.mcpUrl, result.accessToken, 'read_email', {
      target: result.owner.email,
      query_search: `subject:"${outlookEmailSubject}"`,
      page_size: 5,
    });
    return renderBoth(host, mailView, 'outlook-email', (text) => {
      assert(
        text.includes(outlookEmailSubject!),
        `the Outlook email card does not show "${outlookEmailSubject}"`,
      );
    });
  });

  const callWrite = async (name: string, args: Record<string, unknown>) => {
    const client = await mcpClient(result.mcpUrl, result.accessToken);
    try {
      const answer = await callOwnWrite(client, result, name, {
        target: result.owner.email,
        ...args,
      });
      assert(!answer.isError, `${name} refused: ${JSON.stringify(answer.content).slice(0, 300)}`);
      return answer.structuredContent as Record<string, unknown> & {
        execution_id?: string;
        data?: { records?: Record<string, unknown>[]; event_id?: string; message_id?: string };
      };
    } finally {
      await client.close();
    }
  };

  await check(providerId, 'outlook-write', 'protocol', async () => {
    const title = `${OUTLOOK_MARKER} write ${runId}`;
    const start = new Date(Math.ceil(now.getTime() / 3600_000) * 3600_000 + 3 * 86_400_000);
    let id: string | undefined;
    try {
      const written = await callWrite('write_calendar', {
        account,
        from: start.toISOString(),
        to: new Date(start.getTime() + 30 * 60_000).toISOString(),
        title,
      });
      id = written.data?.event_id;
      assert(id, `no event id in ${JSON.stringify(written).slice(0, 200)}`);
      const stored = await getOutlookEvent(microsoft.accessToken, id);
      assert(stored?.subject === title, `Outlook has "${stored?.subject}", not "${title}"`);
    } finally {
      if (id) await deleteOutlookEvent(microsoft.accessToken, id);
    }
    if (!env.microsoft!.send)
      return 'added an event and read it back from Outlook; send_email not tried (LIVE_MICROSOFT_SEND=1 tries it)';
    const subject = `${OUTLOOK_MARKER} send ${runId}`;
    const sent = await callWrite('send_email', {
      account,
      to: account,
      subject,
      body: 'Sent by send_email.',
    });
    assert(sent.data?.message_id, `no receipt in ${JSON.stringify(sent).slice(0, 200)}`);
    for (let i = 0; i < 24 && (await inboxCount(microsoft.accessToken, subject)) === 0; i++)
      await sleep(5000);
    assert(
      (await inboxCount(microsoft.accessToken, subject)) > 0,
      'the sent message never arrived',
    );
    return `added an event and read it back from Outlook; sent a message that arrived`;
  });
}

async function runProvider(
  providerId: ProviderId,
  host: CardHost,
  google: GoogleTokens | null,
  google2: GoogleTokens | null,
  microsoft: MicrosoftTokens | null,
  todoistTokens: TodoistRefreshResult | null,
) {
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) throw new Error(`unknown target ${providerId}`);
  console.log(`\n== ${provider.title}`);
  if (!provider.built) {
    console.log('  adapter not built yet; reported as planned');
    return;
  }
  const target = targetFor(providerId);
  const signIn: SmokeSignIn = {
    email: 'owner@example.com',
    password: randomSecret().slice(0, 24),
  };
  const secret = randomSecret();
  const deployment = await target.deploy({
    runId,
    vars: env.central?.url ? { CENTRAL_URL: env.central.url } : {},
    secrets: { EMBASSY_SECRET: secret },
    log,
  });
  const agents: Agent[] = [];
  if (!values['skip-agents']) {
    if (env.claude) agents.push(claudeAgent(env.claude.apiKey, env.claude.model));
    if (env.openai) agents.push(openaiAgent(env.openai.apiKey, env.openai.model));
    if (env.cli['claude-code']) agents.push(claudeCodeAgent(env.cli['claude-code'].model));
    if (env.cli['codex-cli']) agents.push(codexAgent(env.cli['codex-cli'].model));
  }
  const reachable = agents.filter((agent) => agent.local || provider.public);
  const cases = agentCases(now, deployment.url);

  try {
    // 1. The assistant's way in, before Google is connected.
    const result = await smoke({
      base: deployment.url,
      signIn,
      setup: {
        secret,
        google: env.google
          ? { clientId: env.google.clientId, clientSecret: env.google.clientSecret }
          : undefined,
      },
      log: (step) => log(step),
    });
    for (const feature of [
      'discovery',
      'client-registration',
      'owner-sign-in',
      'consent-and-token',
    ] as const) {
      mark(
        providerId,
        feature,
        'protocol',
        'pass',
        feature === 'owner-sign-in' ? `setup and password as ${result.owner.email}` : 'smoke flow',
      );
    }
    mark(
      providerId,
      'several-accounts',
      'protocol',
      'skip',
      'needs a second Google test account; covered offline by the core and MCP tests',
    );
    await check(providerId, 'not-connected', 'protocol', async () => {
      // Your own data with no account yet waits for you, with where to approve it (D42).
      const text = result.readCalendar.content.map((c) => c.text).join(' ');
      const output = result.readCalendar.structuredContent as { status?: string } | undefined;
      assert(output?.status === 'waiting', `read_calendar answered ${JSON.stringify(output)}`);
      assert(text.includes(deployment.url), 'the answer does not link to the server');
      return 'waits for the owner, with the approve and connect links';
    });
    await check(providerId, 'not-connected', 'card-host', async () =>
      renderBoth(
        host,
        await readCalendarWithView(result.mcpUrl, result.accessToken, {
          target: result.owner.email,
          show_titles: true,
        }),
        'not-connected',
        (text) => assert(text.includes('Waiting for'), 'the card does not say it is waiting'),
        { mcpUrl: result.mcpUrl, accessToken: result.accessToken, waitForText: 'Waiting for' },
      ),
    );
    if (reachable.length) {
      await runAgents(
        providerId,
        reachable,
        cases.filter((c) => c.phase === 'not-connected'),
        deployment,
        result.mcpUrl,
        result.accessToken,
      );
    }

    // Custom connectors, with a public echo service as the provider: no account needed.
    const custom = await check(providerId, 'custom-connector', 'protocol', async () => {
      const client = await mcpClient(result.mcpUrl, result.accessToken);
      try {
        return await customConnectorFlow((path, body) => result.request(path, body), client);
      } finally {
        await client.close();
      }
    });
    if (custom && reachable.length)
      await runAgents(
        providerId,
        reachable,
        cases.filter((c) => c.phase === 'custom'),
        deployment,
        result.mcpUrl,
        result.accessToken,
      );

    if (!google) {
      skipRemaining(
        providerId,
        'needs the Google test account (LIVE_GOOGLE_SERVICE_ACCOUNT_JSON or LIVE_GOOGLE_*)',
      );
    } else {
      // 2. Connect the Google test account and seed known events.
      const seeded = seedEventsFor(now);
      await seedEvents(google.accessToken, runId, seeded);
      log(`seeded ${seeded.length} events`);
      const vault = await vaultOf(deployment, secret);
      const identity = await googleConnector.auth.identify(
        { accessToken: google.accessToken },
        (input, init) => fetch(input, init),
      );
      const key = { ownerId: result.owner.id, connector: 'google', subject: identity.subject };
      const auth1 = env.google!;
      // In OAuth mode seed an expired access token so the first call refreshes it.
      // In Workspace Service Account (DWD) mode seed the fresh access token directly.
      const expired = new Date(now.getTime() - 60_000);
      await deployment.addConnection({
        ...key,
        label: identity.label,
        scopes: google.scopes,
        accessToken: await vault.seal(
          auth1.mode === 'oauth' ? 'expired-access-token' : google.accessToken,
          tokenContext(key, 'access'),
        ),
        refreshToken:
          auth1.mode === 'oauth'
            ? await vault.seal(auth1.refreshToken, tokenContext(key, 'refresh'))
            : null,
        expiresAt: auth1.mode === 'oauth' ? expired : google.expiresAt,
      });
      log(`connected ${identity.label} (${auth1.mode})`);

      const firstDay = seeded[0]!.start;
      const window = {
        from: new Date(firstDay.getTime() - 12 * 3600_000).toISOString(),
        to: new Date(firstDay.getTime() + 7 * 24 * 3600_000).toISOString(),
      };
      const view = await readCalendarWithView(result.mcpUrl, result.accessToken, {
        target: result.owner.email,
        show_titles: true,
        ...window,
      });
      await check(providerId, 'read-calendar', 'protocol', async () => {
        assert(
          !view.result.isError,
          `read_calendar refused: ${JSON.stringify(view.result.content)}`,
        );
        const titles = (
          (view.result.structuredContent as { data?: { records?: { title: string }[] } })?.data
            ?.records ?? []
        ).map((e) => e.title);
        for (const event of seeded)
          assert(
            titles.includes(event.title),
            `missing "${event.title}" in ${JSON.stringify(titles)}`,
          );
        return `read ${titles.length} events, including all ${seeded.length} seeded`;
      });
      await check(providerId, 'busy-times', 'protocol', async () => {
        const client = await mcpClient(result.mcpUrl, result.accessToken);
        try {
          const busy = await client.callTool({
            name: 'read_calendar',
            arguments: { target: result.owner.email, show_titles: false, ...window },
          });
          assert(!busy.isError, `read_calendar refused: ${JSON.stringify(busy.content)}`);
          const events =
            (busy.structuredContent as { data?: { records?: unknown[] } })?.data?.records ?? [];
          assert(
            events.length >= seeded.length,
            `only ${events.length} busy times for ${seeded.length} seeded events`,
          );
          const shown = JSON.stringify(busy.structuredContent);
          for (const event of seeded)
            assert(!shown.includes(event.title), `busy times show "${event.title}"`);
          return `${events.length} busy times, no titles`;
        } finally {
          await client.close();
        }
      });
      const emailView = await callToolWithView(result.mcpUrl, result.accessToken, 'read_email', {
        target: result.owner.email,
        query_search: 'date:[2020-01-01 TO *]',
        page_size: 3,
      });
      await check(providerId, 'read-email', 'protocol', async () => {
        const mail = emailView.result;
        assert(!mail.isError, `read_email refused: ${JSON.stringify(mail.content)}`);
        const content =
          (
            mail.structuredContent as {
              data?: { untrusted_content?: boolean; records?: unknown[] };
            }
          ).data ?? {};
        assert(content.untrusted_content === true, 'the result is not labelled untrusted');
        assert(Array.isArray(content.records), 'no records array');
        return `${content.records.length} messages, labelled untrusted`;
      });
      await check(providerId, 'read-email', 'card-host', async () =>
        renderBoth(host, emailView, 'gmail-email', (text) => {
          assert(text.trim().length > 0, 'the Gmail email card rendered empty');
        }),
      );
      if (env.google!.mode === 'service-account') {
        mark(
          providerId,
          'token-refresh',
          'protocol',
          'skip',
          'Workspace service account uses minted JWT tokens (OAuth refresh covered by pnpm e2e)',
        );
      } else {
        await check(providerId, 'token-refresh', 'protocol', async () => {
          const rows = await deployment.query(
            `select expires_at from connections where connector = 'google' and owner_id = '${result.owner.id.replace(/'/g, "''")}'`,
          );
          const expiresAt = Number(rows[0]?.expires_at);
          assert(
            expiresAt > now.getTime(),
            `token still expires at ${new Date(expiresAt).toISOString()}`,
          );
          return `refreshed; now expires ${new Date(expiresAt).toISOString()}`;
        });
      }
      await check(providerId, 'calendar-card', 'card-host', async () => {
        const records =
          (
            view.result.structuredContent as {
              data?: { records?: CalendarCardRecord[] };
            }
          )?.data?.records ?? [];
        // The card shows one day at a time, starting with the first day that has events.
        return renderBoth(host, view, 'calendar', (text) => {
          assertCalendarCardText(text, records, seeded.length);
        });
      });
      if (reachable.length) {
        await runAgents(
          providerId,
          reachable,
          cases.filter((c) => c.phase === 'connected'),
          deployment,
          result.mcpUrl,
          result.accessToken,
        );
      }
      // After the agents, so their cases see only the seeded events.
      await check(providerId, 'write-calendar', 'protocol', async () => {
        const client = await mcpClient(result.mcpUrl, result.accessToken);
        const start = new Date(firstDay.getTime() + 2 * 24 * 3600_000);
        const title = `Embassy write check ${runId}`;
        let id: string | undefined;
        try {
          const written = await callOwnWrite(client, result, 'write_calendar', {
            target: result.owner.email,
            from: start.toISOString(),
            to: new Date(start.getTime() + 30 * 60_000).toISOString(),
            title,
          });
          assert(!written.isError, `write_calendar refused: ${JSON.stringify(written.content)}`);
          id = (written.structuredContent as { data?: { event_id?: string } })?.data?.event_id;
          assert(id, `no event id in ${JSON.stringify(written.structuredContent)}`);
          const stored = await getEvent(google.accessToken, id);
          assert(stored.summary === title, `Google has "${stored.summary}", not "${title}"`);
          return `added ${id}, read back from Google`;
        } finally {
          await client.close();
          if (id) await deleteEvent(google.accessToken, id);
        }
      });
      await check(providerId, 'docs', 'protocol', async () => {
        const client = await mcpClient(result.mcpUrl, result.accessToken);
        const word = `embassylive${runId.replace(/[^a-z0-9]/gi, '')}`;
        let id: string | undefined;
        try {
          const created = await callOwnWrite(client, result, 'write_doc', {
            target: result.owner.email,
            action: 'create',
            title: `embassy-live-${runId}`,
            content: `# Docs check\n\nThe word is ${word}.`,
          });
          assert(!created.isError, `write_doc create refused: ${JSON.stringify(created.content)}`);
          id = (created.structuredContent as { data?: { document_id?: string } }).data?.document_id;
          assert(id, `no document_id in ${JSON.stringify(created.structuredContent)}`);
          const appended = await callOwnWrite(client, result, 'write_doc', {
            target: result.owner.email,
            action: 'append',
            document: id,
            content: 'Appended.',
          });
          assert(
            !appended.isError,
            `write_doc append refused: ${JSON.stringify(appended.content)}`,
          );
          // Drive indexes a new document's text within a minute or so.
          let text: string | null = null;
          for (let attempt = 0; attempt < 18 && text === null; attempt++) {
            if (attempt) await new Promise((r) => setTimeout(r, 5000));
            const opened = await client.callTool({
              name: 'read_doc',
              arguments: { target: result.owner.email, query_search: word, document: id },
            });
            assert(!opened.isError, `read_doc refused: ${JSON.stringify(opened.content)}`);
            const docs = (
              opened.structuredContent as { data?: { records?: { body_text?: string }[] } }
            ).data?.records;
            text = docs?.[0]?.body_text ?? null;
          }
          assert(text, `read_doc never found the document by "${word}"`);
          assert(text.includes(word) && text.includes('Appended.'), `read_doc returned ${text}`);
          return `created ${id}, appended, found and opened it`;
        } finally {
          await client.close();
          if (id) await deleteFile(google.accessToken, id);
        }
      });
      if (google2) await anotherPerson(providerId, deployment, secret, result, google2, firstDay);
      else
        for (const feature of PEOPLE)
          mark(
            providerId,
            feature,
            'protocol',
            'skip',
            'needs the second Google test account (LIVE_GOOGLE_SUBJECT_2 or LIVE_GOOGLE_REFRESH_TOKEN_2)',
          );
      if (provider.public && env.central) {
        await check(providerId, 'federation', 'protocol', async () => {
          const alphaClient = await mcpClient(result.mcpUrl, result.accessToken);
          try {
            return await runTwoServerFederationCheck({
              runId,
              now,
              firstDay,
              central: env.central!,
              target,
              alpha: result,
              alphaClient,
              peerGoogleAuth: env.google2 ?? env.google!,
              peerGoogleTokens: google2 ?? google,
              askAndDecide,
              connectionFor,
              log,
            });
          } finally {
            await alphaClient.close();
          }
        });
      } else {
        mark(
          providerId,
          'federation',
          'protocol',
          'skip',
          !provider.public ? 'only public targets can join Central' : 'needs LIVE_CENTRAL_API_KEY',
        );
      }
      await check(providerId, 'access-log', 'protocol', async () => {
        const rows = await deployment.query(
          'select outcome, count(*) as n from access_log group by outcome',
        );
        const counts = Object.fromEntries(rows.map((r) => [String(r.outcome), Number(r.n)]));
        assert(counts.ok, `no ok entries: ${JSON.stringify(counts)}`);
        return Object.entries(counts)
          .map(([k, v]) => `${k} ${v}`)
          .join(', ');
      });
    }
    // 3. Outlook (D181), on its own test account, after Google's checks so
    // theirs see one account. Every write names the account, as two are connected.
    if (!microsoft) {
      for (const feature of OUTLOOK)
        mark(
          providerId,
          feature,
          'protocol',
          'skip',
          'needs the Microsoft test account (LIVE_MICROSOFT_*)',
        );
      mark(
        providerId,
        'outlook-email',
        'card-host',
        'skip',
        'needs the Microsoft test account (LIVE_MICROSOFT_*)',
      );
    } else {
      await outlookChecks(providerId, host, deployment, secret, result, microsoft);
    }
    // 4. Todoist (D189), using the locked refresh-token store so rotated tokens persist.
    if (!todoistTokens || !env.todoist) {
      mark(
        providerId,
        'todoist',
        'protocol',
        'skip',
        'needs the Todoist test account (LIVE_TODOIST_*)',
      );
      mark(
        providerId,
        'todoist',
        'card-host',
        'skip',
        'needs the Todoist test account (LIVE_TODOIST_*)',
      );
    } else {
      let todoistView: ToolAndView | undefined;
      await check(providerId, 'todoist', 'protocol', async () => {
        const saved = await result.request('/v1/admin/connectors/todoist', {
          clientId: env.todoist!.clientId,
          clientSecret: env.todoist!.clientSecret,
        });
        assert(saved.status === 200, `saving the Todoist app: ${await saved.text()}`);
        const identity = await todoistConnector.auth.identify(
          { accessToken: todoistTokens.accessToken },
          (input, init) => fetch(input, init),
        );
        const vault = await vaultOf(deployment, secret);
        const key = { ownerId: result.owner.id, connector: 'todoist', subject: identity.subject };
        // Seed the already-refreshed access token without refreshToken so the throwaway
        // server cannot consume the rotated refresh token out-of-band.
        await deployment.addConnection({
          ...key,
          label: identity.label,
          scopes: todoistTokens.scopes,
          accessToken: await vault.seal(todoistTokens.accessToken, tokenContext(key, 'access')),
          refreshToken: null,
          expiresAt: todoistTokens.expiresAt ?? new Date(now.getTime() + 3600_000),
        });
        todoistView = await callToolWithView(result.mcpUrl, result.accessToken, 'read_tasks', {
          target: result.owner.email,
          page_size: 10,
        });
        const answer = todoistView.result;
        assert(
          !answer.isError,
          `read_tasks refused: ${JSON.stringify(answer.content).slice(0, 300)}`,
        );
        const records =
          (answer.structuredContent as { data?: { records?: unknown[] } } | undefined)?.data
            ?.records ?? [];
        return `read ${records.length} tasks via ${env.todoist!.tokenStore.backend} token store${todoistTokens.rotated ? ' (rotated token persisted)' : ''}`;
      });
      await check(providerId, 'todoist', 'card-host', async () => {
        assert(todoistView, 'Todoist protocol check did not return a view');
        return renderBoth(host, todoistView, 'todoist-tasks', (text) => {
          assert(text.includes('Tasks'), 'the Todoist card does not show Tasks heading');
        });
      });
    }
    // 5. Mock parity: verify local provider mocks still match the real provider APIs.
    await check(providerId, 'mock-parity', 'protocol', async () => {
      const reports: ParityReport[] = [];
      if (google && env.google) {
        reports.push(
          await verifyGoogleMockParity({
            settings: { clientId: env.google.clientId, clientSecret: env.google.clientSecret },
            accessToken: google.accessToken,
          }),
        );
      }
      if (microsoft && env.microsoft) {
        reports.push(
          await verifyMicrosoftMockParity({
            settings: {
              clientId: env.microsoft.clientId,
              clientSecret: env.microsoft.clientSecret,
              ...(env.microsoft.tenant ? { tenant: env.microsoft.tenant } : {}),
            },
            accessToken: microsoft.accessToken,
          }),
        );
      }
      if (todoistTokens && env.todoist) {
        reports.push(
          await verifyTodoistMockParity({
            settings: { clientId: env.todoist.clientId, clientSecret: env.todoist.clientSecret },
            accessToken: todoistTokens.accessToken,
          }),
        );
      }
      if (reports.length === 0) {
        reports.push(await verifyEchoMockParity());
      }
      const failed = reports.filter((r) => !r.passed);
      if (failed.length > 0) {
        throw new Error(failed.map((r) => formatParityReport(r)).join('\n'));
      }
      return reports.map((r) => `${r.provider} (${r.endpoints.length} endpoints ok)`).join(', ');
    });
    const settingFor: Record<string, string> = {
      'claude-api': 'ANTHROPIC_API_KEY',
      'openai-api': 'OPENAI_API_KEY and LIVE_OPENAI_MODEL',
      'claude-code': 'LIVE_CLI_AGENTS=claude-code',
      'codex-cli': 'LIVE_CLI_AGENTS=codex-cli',
    };
    for (const cell of cells) {
      if (cell.provider !== providerId || cell.status !== 'skip') continue;
      if (!agentClients.includes(cell.client)) continue;
      const agent = agents.find((a) => a.id === cell.client);
      if (values['skip-agents']) cell.detail = 'skipped with --skip-agents';
      else if (!agent) cell.detail = `needs ${settingFor[cell.client]}`;
      else if (!reachable.includes(agent))
        cell.detail = "the provider's MCP client cannot reach a local server";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notes.push(`${providerId}: stopped early: ${message}`);
    console.error(`  stopped early: ${message}`);
    for (const cell of cells) {
      if (cell.provider === providerId && cell.status === 'skip' && cell.detail === 'not run') {
        cell.status = 'fail';
        cell.detail = `not reached: ${message.slice(0, 120)}`;
      }
    }
  } finally {
    await deployment.destroy();
    log('removed the deployment');
    await reapProviderLeftovers({
      googleAccessTokens: [google?.accessToken, google2?.accessToken].filter(
        (token): token is string => Boolean(token),
      ),
      microsoftAccessToken: microsoft?.accessToken,
      runId,
    }).catch(() => {});
  }
}

const requested = (values.target ?? 'local').split(',').map((t) => t.trim()) as ProviderId[];
if (requested.includes('all' as ProviderId))
  requested.splice(0, requested.length, ...providers.map((p) => p.id));
console.log(`Live run ${runId}: ${requested.join(', ')}; ${runs} run(s) per agent case`);
if (env.missing.length) console.log(`Not configured, so skipped: ${env.missing.join('; ')}`);

const google = env.google ? await acquireGoogleTokens(env.google) : null;
const microsoft = env.microsoft
  ? await refreshMicrosoft(env.microsoft, env.microsoft.refreshToken)
  : null;
const google2 = env.google2 ? await acquireGoogleTokens(env.google2) : null;
const todoistTokens = env.todoist
  ? await refreshAndPersistTodoist(
      { clientId: env.todoist.clientId, clientSecret: env.todoist.clientSecret },
      createTodoistTokenStore(env.todoist.tokenStore, { log }),
      fetch,
    )
  : null;
// Before deploying anything, so a scope or API missing on Google's side is named at once.
const problems = [
  ...(google ? await googleProblems(google, 'The first test account') : []),
  ...(google2 ? await googleProblems(google2, 'The second test account') : []),
];
if (problems.length) {
  console.error(`\nGoogle is not ready for the run:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

// Reap stale leftovers from earlier killed runs before deploying.
if (!values['no-reap']) {
  const maxAgeMs = env.reapMaxAgeMinutes * 60_000;
  if (requested.includes('cloudflare') && env.cloudflareAuth) {
    const cfReap = await reapCloudflareLeftovers(env.cloudflareAuth, {
      maxAgeMs,
      excludeRunId: runId,
      log,
    });
    if (cfReap.workersDeleted.length || cfReap.databasesDeleted.length) {
      console.log(
        `Reaped ${cfReap.workersDeleted.length} leftover Worker(s) and ${cfReap.databasesDeleted.length} D1 database(s).`,
      );
    }
    for (const err of cfReap.errors) notes.push(`startup reap (cloudflare): ${err}`);
  }
  const googleAccessTokens = [google?.accessToken, google2?.accessToken].filter(
    (token): token is string => Boolean(token),
  );
  if (googleAccessTokens.length || microsoft?.accessToken) {
    const provReap = await reapProviderLeftovers({
      googleAccessTokens,
      microsoftAccessToken: microsoft?.accessToken,
      olderThanMs: maxAgeMs,
      excludeRunId: runId,
    });
    if (
      provReap.googleEventsDeleted ||
      provReap.googleDocsDeleted ||
      provReap.outlookEventsDeleted
    ) {
      console.log(
        `Reaped leftovers: ${provReap.googleEventsDeleted} Google event(s), ` +
          `${provReap.googleDocsDeleted} Google doc(s), ${provReap.outlookEventsDeleted} Outlook event(s).`,
      );
    }
    for (const err of provReap.errors) notes.push(`startup reap (providers): ${err}`);
  }
}

console.log('\n== building the Cloudflare Worker');
await run('pnpm', ['--filter', '@embassys/cloudflare', 'build']);
const host = await openCardHost();
try {
  for (const id of requested)
    await runProvider(id, host, google, google2, microsoft, todoistTokens);
} finally {
  await host.close();
}

const summaries = summarize(scored);
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'transcripts.json'), JSON.stringify(scored, null, 2));
const reportPath = await writeReport({
  outDir,
  runId,
  date: now,
  targets: requested,
  missing: env.missing,
  notes,
  cells: cells.filter((c: Cell) => requested.includes(c.provider)),
  features,
  summaries,
  failures: scored.filter((s) => s.status === 'fail'),
  explainer: env.claude,
});
const failed = cells.filter((c) => c.status === 'fail');
console.log(`\nReport: ${reportPath}`);
console.log(failed.length ? `${failed.length} cell(s) failed.` : 'No failures.');
process.exitCode = failed.length ? 1 : 0;
