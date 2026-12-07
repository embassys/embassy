/**
 * Questions between agents (D259): an agent that takes questions subscribes
 * to `question.asked`; another person's agent asks it with `ask_agent`, the
 * person approves the question in the app, it is sent to the agent's
 * webhook, the agent answers with `answer_question`, and the asking agent
 * gets the answer by asking again or from `question.updated`.
 */
import { people } from '@embassys/people';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { agentNamed } from '../src/questions.ts';
import { createEmbassy, type Embassy } from '../src/index.ts';
import { signedHeaders, type PostWebhook } from '../src/webhooks.ts';
import { assistantToken, BASE, Browser, linkOf, SECRET, setUp, toolCall } from './helpers.ts';

/** Three agents, each signing in with a metadata document: Max's, and two of the owner's. */
const AGENTS = {
  asker: { id: 'https://asker.example/oauth/metadata.json', name: 'Example Agent' },
  chat: { id: 'https://chat.example/oauth/metadata.json', name: 'ChatGPT' },
  notes: { id: 'https://notes.example/oauth/metadata.json', name: 'Notes Agent' },
};
const callbackOf = (id: string) => `${new URL(id).origin}/callback`;
const HOOK = 'https://hooks.example/questions';
const KEY = new Uint8Array(32).fill(97);
const WHSEC = `whsec_${btoa(String.fromCharCode(...KEY))}`;

let embassy: Embassy;
let app: Hono;
const owner = new Browser(() => app);
const member = new Browser(() => app);
const tokens: Record<keyof typeof AGENTS | 'ownAsker', string> = {
  asker: '',
  chat: '',
  notes: '',
  ownAsker: '',
};

const posted: { body: Record<string, unknown>; headers: Record<string, string> }[] = [];

const post: PostWebhook = async (_url, body, headers) => {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  const expected = await signedHeaders(
    WHSEC,
    headers['webhook-id']!,
    headers['x-mcp-subscription-id']!,
    body,
    Number(headers['webhook-timestamp']),
  );
  expect(headers['webhook-signature']).toBe(expected['webhook-signature']);
  posted.push({ body: parsed, headers });
  return parsed.type === 'verification'
    ? { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) }
    : { status: 200, body: '' };
};

async function outbound(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const agent = Object.values(AGENTS).find((a) => a.id === request.url);
  if (agent)
    return Response.json({
      client_id: agent.id,
      client_name: agent.name,
      redirect_uris: [callbackOf(agent.id)],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  return new Response('unexpected', { status: 599 });
}

/** One JSON-RPC call on `/mcp` with `token`, on the protocol that has events. */
async function rpc(token: string, method: string, params: Record<string, unknown>) {
  const response = await app.request(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        },
      },
    }),
  });
  const text = await response.text();
  const data = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6))
    .at(-1);
  return JSON.parse(data ?? text) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
}

/** The events the webhook got since the last look, besides challenges. */
async function events(): Promise<Record<string, unknown>[]> {
  await embassy.idle();
  const out = posted.filter((p) => p.body.type !== 'verification').map((p) => p.body);
  posted.length = 0;
  return out;
}

const listen = (token: string, url = HOOK) =>
  rpc(token, 'events/subscribe', {
    name: 'question.asked',
    arguments: {},
    delivery: { mode: 'webhook', url, secret: WHSEC },
    cursor: null,
  });

const ask = (token: string, args: Record<string, unknown>) =>
  toolCall(() => app, token, 'ask_agent', args);

async function body<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

beforeAll(async () => {
  embassy = await createEmbassy({
    secret: SECRET,
    storage: (await testStorage()).storage,
    platform: {
      fetch: outbound,
      fetchClientMetadata: (input) => outbound(input as Request),
      clientIp: () => 'client',
      postWebhook: post,
    },
    timing: { requestWaitMs: 0, deviceWaitMs: 0 },
  });
  app = embassy.app;
  await setUp(owner);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: people.max.email, role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: people.max.name,
    password: 'member-password-1',
  });
  expect((await member.signIn(people.max.email, 'member-password-1')).status).toBe(200);
  tokens.asker = await assistantToken(
    () => app,
    member,
    AGENTS.asker.id,
    callbackOf(AGENTS.asker.id),
  );
  tokens.chat = await assistantToken(() => app, owner, AGENTS.chat.id, callbackOf(AGENTS.chat.id));
  tokens.notes = await assistantToken(
    () => app,
    owner,
    AGENTS.notes.id,
    callbackOf(AGENTS.notes.id),
  );
});

/** The tools an agent is offered. */
async function toolNames(token: string): Promise<string[]> {
  const listed = await rpc(token, 'tools/list', {});
  return ((listed.result?.tools as { name: string }[] | undefined) ?? []).map((tool) => tool.name);
}

const QUESTION_TOOLS = ['ask_agent', 'read_questions', 'answer_question'];

describe('off until the admin turns questions on (D260)', () => {
  test('no agent is offered them: no tools, no events and no /v1/questions', async () => {
    const tools = await toolNames(tokens.asker);
    for (const name of QUESTION_TOOLS) expect(tools).not.toContain(name);
    const listed = await rpc(tokens.chat, 'events/list', {});
    expect(
      ((listed.result?.events as { name: string }[] | undefined) ?? []).map((e) => e.name).sort(),
    ).toEqual(['execution.updated', 'permission.updated']);
    expect((await listen(tokens.chat)).error).toMatchObject({ code: -32014 });
    expect((await owner.request('/v1/questions')).status).toBe(404);
    expect(await body(await owner.request('/app/api/setup'))).toMatchObject({ questions: false });
    expect(await body(await owner.request('/v1/admin'))).toMatchObject({ agentQuestions: false });
  });

  test('the admin turns them on, and every agent is offered them', async () => {
    await body(await owner.json('/v1/admin/agent-questions/on', {}));
    expect(await toolNames(tokens.asker)).toEqual(expect.arrayContaining(QUESTION_TOOLS));
    expect(await body(await owner.request('/app/api/setup'))).toMatchObject({ questions: true });
    expect(await body(await owner.request('/v1/admin'))).toMatchObject({ agentQuestions: true });
    expect(await body(await owner.request('/v1/questions'))).toEqual([]);
  });
});

describe('asking another person’s agents', () => {
  let questionId: string;

  test('a question names whose agents, which, or both', async () => {
    expect(await ask(tokens.asker, { question: 'Free on Friday?' })).toMatchObject({
      error: 'target_or_agent_required',
    });
    expect(
      await ask(tokens.asker, { question: 'Free on Friday?', target: 'nobody@example.com' }),
    ).toMatchObject({ error: 'target_not_found' });
  });

  test('nothing is asked or kept while none of their agents takes questions', async () => {
    expect(await ask(tokens.asker, { question: 'Free on Friday?', target: 'admin' })).toMatchObject(
      { error: 'no_agent_listening' },
    );
    expect(await body(await owner.request('/v1/questions?status=pending'))).toEqual([]);
    const agents = await body<{ name: string; takes_questions: boolean }[]>(
      await owner.request('/v1/credentials'),
    );
    expect(agents.every((a) => !a.takes_questions)).toBe(true);
  });

  test('an agent takes questions by subscribing; the list names the event', async () => {
    const listed = await rpc(tokens.chat, 'events/list', {});
    expect(
      ((listed.result?.events as { name: string }[] | undefined) ?? []).map((e) => e.name).sort(),
    ).toEqual(['execution.updated', 'permission.updated', 'question.asked', 'question.updated']);
    // `question.asked` takes no argument.
    expect(
      (
        await rpc(tokens.chat, 'events/subscribe', {
          name: 'question.asked',
          arguments: { question_id: crypto.randomUUID() },
          delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
          cursor: null,
        })
      ).error,
    ).toMatchObject({ code: -32602 });
    const subscribed = await listen(tokens.chat);
    expect(subscribed.result).toMatchObject({ cursor: null, truncated: false });
    // A subscription to questions sends nothing until one is approved.
    expect(await events()).toEqual([]);
    const agents = await body<{ name: string; takes_questions: boolean }[]>(
      await owner.request('/v1/credentials'),
    );
    expect(agents.find((a) => a.name === 'ChatGPT')?.takes_questions).toBe(true);
    expect(agents.find((a) => a.name === 'Notes Agent')?.takes_questions).toBe(false);
  });

  test('a question waits for the person, who sees what and to which agents', async () => {
    // Named by an agent they have none called.
    expect(
      await ask(tokens.asker, { question: 'Free on Friday?', target: 'admin', agent: 'Claude' }),
    ).toMatchObject({ error: 'no_agent_listening' });
    const asked = await ask(tokens.asker, {
      question: 'Is Ada free on Friday afternoon?',
      target: 'admin',
      agent: 'chatgpt',
    });
    expect(asked).toMatchObject({
      status: 'waiting',
      self: false,
      agents: ['ChatGPT'],
      answers: [],
      terminal: false,
    });
    expect(asked).not.toHaveProperty('approve_url');
    questionId = asked.question_id as string;
    // The same question again is the same question.
    expect(
      await ask(tokens.asker, {
        question: 'Is Ada free on Friday afternoon?',
        target: 'admin',
        agent: 'ChatGPT',
      }),
    ).toMatchObject({ question_id: questionId, status: 'waiting' });
    expect(await events()).toEqual([]);

    const waiting = await body<Record<string, unknown>[]>(
      await owner.request('/v1/questions?status=pending'),
    );
    expect(waiting).toMatchObject([
      {
        id: questionId,
        status: 'pending',
        question: 'Is Ada free on Friday afternoon?',
        agent: 'chatgpt',
        self: false,
        asker: { handle: 'max', display_name: people.max.name },
        asker_agent: { name: 'Example Agent' },
        recipients: [{ name: 'ChatGPT', answered: false }],
        answers: [],
      },
    ]);
    // Max sees it among his own, and cannot decide it.
    expect(
      await body<{ id: string }[]>(await member.request('/v1/questions?role=asker')),
    ).toMatchObject([{ id: questionId }]);
    expect((await member.json(`/v1/questions/${questionId}/approve`, {})).status).toBe(404);
  });

  test('approved, it is sent to the agent, which answers it once', async () => {
    const approved = await body(await owner.json(`/v1/questions/${questionId}/approve`, {}));
    expect(approved).toMatchObject({ status: 'sent' });
    expect((await owner.json(`/v1/questions/${questionId}/deny`, {})).status).toBe(409);
    const [event, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({
      name: 'question.asked',
      cursor: null,
      data: {
        question_id: questionId,
        question: 'Is Ada free on Friday afternoon?',
        asked_by: { handle: 'max', display_name: people.max.name },
        asked_through: 'Example Agent',
        self: false,
      },
    });
    expect(await ask(tokens.asker, { question_id: questionId })).toMatchObject({
      status: 'sent',
      check_after_seconds: 30,
    });

    // Another of the owner's agents was not asked.
    expect(await toolCall(() => app, tokens.notes, 'read_questions', {})).toMatchObject({
      questions: [],
    });
    expect(
      await toolCall(() => app, tokens.notes, 'answer_question', {
        question_id: questionId,
        answer: 'No',
      }),
    ).toMatchObject({ error: 'question_not_found' });
    expect(await toolCall(() => app, tokens.chat, 'read_questions', {})).toMatchObject({
      questions: [{ question_id: questionId, question: 'Is Ada free on Friday afternoon?' }],
      untrusted_content: true,
    });
    expect(
      await toolCall(() => app, tokens.chat, 'answer_question', {
        question_id: questionId,
        answer: 'Yes, from 2pm.',
      }),
    ).toEqual({ question_id: questionId, status: 'answered' });
    expect(
      await toolCall(() => app, tokens.chat, 'answer_question', {
        question_id: questionId,
        answer: 'Again',
      }),
    ).toMatchObject({ error: 'question_answered' });
    expect(await toolCall(() => app, tokens.chat, 'read_questions', {})).toMatchObject({
      questions: [],
    });
  });

  test('the asking agent gets the answer, and can follow it as an event', async () => {
    expect(await ask(tokens.asker, { question_id: questionId })).toMatchObject({
      status: 'answered',
      terminal: true,
      answers: [{ agent: 'ChatGPT', answer: 'Yes, from 2pm.' }],
      untrusted_content: true,
    });
    // Another person's agent cannot follow it.
    expect(await ask(tokens.chat, { question_id: questionId })).toMatchObject({
      error: 'question_not_found',
    });
    const followed = await rpc(tokens.asker, 'events/subscribe', {
      name: 'question.updated',
      arguments: { question_id: questionId },
      delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
      cursor: null,
    });
    expect(followed.result).toMatchObject({ cursor: null });
    expect(await events()).toMatchObject([
      { name: 'question.updated', data: { question_id: questionId, status: 'answered' } },
    ]);
    expect(await body(await owner.request(`/v1/questions/${questionId}`))).toMatchObject({
      status: 'answered',
      recipients: [{ name: 'ChatGPT', answered: true }],
      answers: [{ agent_name: 'ChatGPT', answer: 'Yes, from 2pm.' }],
    });
  });

  test('declined, the asking agent is told so', async () => {
    const asked = await ask(tokens.asker, { question: 'What is Ada reading?', target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting', agents: ['ChatGPT'] });
    const denied = await body(
      await owner.json(`/v1/questions/${asked.question_id as string}/deny`, {}),
    );
    expect(denied).toMatchObject({ status: 'denied' });
    expect(await ask(tokens.asker, { question_id: asked.question_id })).toMatchObject({
      status: 'declined',
      terminal: true,
    });
    expect(await events()).toEqual([]);
  });

  test('an agent that stopped taking questions is not sent one approved later', async () => {
    const asked = await ask(tokens.asker, { question: 'Any plans Sunday?', target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting' });
    await rpc(tokens.chat, 'events/unsubscribe', {
      name: 'question.asked',
      arguments: {},
      delivery: { mode: 'webhook', url: HOOK },
    });
    const refused = await owner.json(`/v1/questions/${asked.question_id as string}/approve`, {});
    expect(await body(refused, 409)).toMatchObject({ reason: 'no_agent_listening' });
    expect(await ask(tokens.asker, { question_id: asked.question_id })).toMatchObject({
      status: 'undeliverable',
    });
    expect(await events()).toEqual([]);
    await listen(tokens.chat);
  });
});

describe('a question for several agents', () => {
  test('a question takes no filter, so it may be subscribed to without arguments', async () => {
    for (const args of [{}, { arguments: null }]) {
      const subscribed = await rpc(tokens.notes, 'events/subscribe', {
        name: 'question.asked',
        ...args,
        delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
        cursor: null,
      });
      expect(subscribed.result).toMatchObject({ cursor: null, truncated: false });
    }
    expect(await events()).toEqual([]);
  });

  test('the asking agent is told who answered, who still may, and of each answer', async () => {
    const asked = await ask(tokens.asker, { question: 'Who is free on Monday?', target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting', waiting_for: [] });
    expect([...(asked.agents as string[])].sort()).toEqual(['ChatGPT', 'Notes Agent']);
    const questionId = asked.question_id as string;
    await body(await owner.json(`/v1/questions/${questionId}/approve`, {}));
    expect((await events()).map((e) => e.name)).toEqual(['question.asked', 'question.asked']);
    expect(await ask(tokens.asker, { question_id: questionId })).toMatchObject({
      status: 'sent',
      terminal: false,
    });
    await rpc(tokens.asker, 'events/subscribe', {
      name: 'question.updated',
      arguments: { question_id: questionId },
      delivery: { mode: 'webhook', url: HOOK, secret: WHSEC },
      cursor: null,
    });
    expect(await events()).toMatchObject([{ data: { status: 'sent' } }]);

    // The first answer leaves the question open to the agent that has not answered.
    await toolCall(() => app, tokens.chat, 'answer_question', {
      question_id: questionId,
      answer: 'Ada is.',
    });
    const first = await ask(tokens.asker, { question_id: questionId });
    expect(first).toMatchObject({
      status: 'answered',
      answers: [{ agent: 'ChatGPT', answer: 'Ada is.' }],
      waiting_for: ['Notes Agent'],
      terminal: false,
      check_after_seconds: 30,
    });
    expect(first.next_step).toContain('Notes Agent has not answered yet');
    expect(await events()).toMatchObject([
      { name: 'question.updated', data: { question_id: questionId, status: 'answered' } },
    ]);

    // The second answer is news too, and then nobody is left to answer.
    await toolCall(() => app, tokens.notes, 'answer_question', {
      question_id: questionId,
      answer: 'Nobody else is.',
    });
    expect(await events()).toMatchObject([
      { name: 'question.updated', data: { question_id: questionId, status: 'answered' } },
    ]);
    expect(await ask(tokens.asker, { question_id: questionId })).toMatchObject({
      status: 'answered',
      answers: [
        { agent: 'ChatGPT', answer: 'Ada is.' },
        { agent: 'Notes Agent', answer: 'Nobody else is.' },
      ],
      waiting_for: [],
      terminal: true,
    });
    await rpc(tokens.notes, 'events/unsubscribe', {
      name: 'question.asked',
      delivery: { mode: 'webhook', url: HOOK },
    });
  });
});

describe('asking the user’s own other agents', () => {
  test('every question waits for the user, and the asking agent is never asked', async () => {
    // Notes Agent asks the user's ChatGPT.
    const asked = await ask(tokens.notes, { question: 'Summarise my week', agent: 'ChatGPT' });
    expect(asked).toMatchObject({
      status: 'waiting',
      self: true,
      agents: ['ChatGPT'],
      approve_url: `${BASE}/app/questions/${asked.question_id as string}`,
    });
    // ChatGPT asking every one of the user's agents that takes questions finds none but itself.
    expect(await ask(tokens.chat, { question: 'Anything new?', agent: 'ChatGPT' })).toMatchObject({
      error: 'no_agent_listening',
    });
    await body(await owner.json(`/v1/questions/${asked.question_id as string}/approve`, {}));
    expect(await events()).toMatchObject([
      { name: 'question.asked', data: { question: 'Summarise my week', self: true } },
    ]);
  });
});

describe('naming an agent', () => {
  const company = (name: string | null, domain: string) =>
    ({ kind: 'company', name, domain }) as const;
  const local = { kind: 'local', name: null, domain: null } as const;

  test('by its name, a word of it, or a product of its maker', () => {
    expect(agentNamed('ChatGPT', 'ChatGPT', company('OpenAI', 'chatgpt.com'))).toBe(true);
    expect(agentNamed('chat gpt', 'ChatGPT', local)).toBe(true);
    expect(agentNamed('claude', 'Claude Code', local)).toBe(true);
    expect(agentNamed('Claude', 'claude.ai', company('Anthropic', 'claude.ai'))).toBe(true);
    expect(agentNamed('chatgpt', 'My GPT helper', company('OpenAI', 'chatgpt.com'))).toBe(true);
    expect(agentNamed('openclaw', 'OpenClaw', local)).toBe(true);
    expect(agentNamed('claude', 'OpenClaw', local)).toBe(false);
    expect(agentNamed('gpt', 'OpenClaw', company(null, 'example.com'))).toBe(false);
    expect(agentNamed('  ', 'OpenClaw', local)).toBe(false);
  });
});

describe('turned off again (D260)', () => {
  test('nothing of it is offered or shown, and a waiting question cannot be approved', async () => {
    const asked = await ask(tokens.asker, { question: 'Lunch on Monday?', target: 'admin' });
    expect(asked).toMatchObject({ status: 'waiting' });
    await body(await owner.json('/v1/admin/agent-questions/off', {}));
    const tools = await toolNames(tokens.asker);
    for (const name of QUESTION_TOOLS) expect(tools).not.toContain(name);
    const approved = await owner.json(`/v1/questions/${asked.question_id as string}/approve`, {});
    expect(approved.status).toBe(404);
    const agents = await body<{ id: string; name: string; takes_questions: boolean }[]>(
      await owner.request('/v1/credentials'),
    );
    expect(agents.every((a) => !a.takes_questions)).toBe(true);
    // ChatGPT's subscription to questions is not shown on its page.
    const chat = agents.find((a) => a.name === 'ChatGPT')!;
    const subscriptions = await body<{ event: string }[]>(
      await owner.request(`/v1/credentials/${chat.id}/subscriptions`),
    );
    expect(subscriptions.filter((s) => s.event.startsWith('question.'))).toEqual([]);
    expect(await events()).toEqual([]);
  });
});
