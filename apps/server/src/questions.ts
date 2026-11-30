/**
 * Questions between agents (D259). One person's agent asks another person's
 * agents a question, or the user's own other agents (`ask_agent`); the
 * person whose agents are asked (the owner) approves each question in the
 * app; it is then sent to each of their agents that took questions when it
 * was asked and still does, as a `question.asked` event to the webhook the
 * agent subscribed (`McpEvents`); an agent answers with `answer_question`,
 * and the agent that asked gets the answer by asking again, by following
 * the question, or from its `question.updated` subscription.
 *
 * - A question names whose agents (`target`, the user when left out), which
 *   (`agent`, every one that takes questions when left out), or both; never
 *   neither.
 * - Only an agent subscribed to `question.asked` can be asked: with none,
 *   the question is refused and nothing is kept or sent.
 * - Every question waits for its owner's approval, the user's own too.
 * - The question and its answers are sealed by the vault, bound to the
 *   question and the agent, and go a week after the question ends.
 */
import type { EmbassyAuth } from '@embassys/auth';
import {
  AccessError,
  backoffMs,
  canonical,
  type AppLinks,
  type Decisions,
  type MayHold,
  type People,
  type Person,
  type Vault,
} from '@embassys/core';
import {
  QuestionError,
  type AskedQuestionResult,
  type AskInput,
  type McpCaller,
  type QuestionsPort,
} from '@embassys/mcp';
import {
  idOf,
  questionStatus,
  type AgentQuestion,
  type Id,
  type QuestionStatus,
  type Storage,
} from '@embassys/storage';
import { assistantMaker, type AssistantMaker } from './assistant-maker.ts';
import { agentsOf, type Agent } from './credentials.ts';
import type { Emit } from './events.ts';
import type { AskedQuestion, McpEvents } from './mcp-events.ts';
import { userBrief } from './permission-api.ts';

const HOUR_MS = 60 * 60 * 1000;
/** How long a question waits for its owner, and then for an answer once sent. */
export const QUESTION_TTL_MS = 24 * HOUR_MS;
/** One asker's questions that may wait for one owner at once. */
export const MAX_PENDING_QUESTIONS = 20;

/** Product names people call each company's agents by, beside the name an agent registered. */
const MAKER_NAMES: Record<string, readonly string[]> = {
  Anthropic: ['claude', 'anthropic'],
  OpenAI: ['chatgpt', 'openai', 'gpt', 'codex'],
  Google: ['gemini', 'google'],
  Meta: ['muse', 'meta', 'metaai'],
  xAI: ['grok', 'xai'],
  Microsoft: ['copilot', 'microsoft'],
  'Mistral AI': ['mistral', 'lechat'],
  Perplexity: ['perplexity'],
  Anysphere: ['cursor'],
};

/** A name as it is compared: letters and digits only, lowercase. */
function plain(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Whether `asked` names an agent called `name` made by `maker`: its name or a
 * word of it ("Claude" names "Claude Code"), or a product of its maker's
 * ("ChatGPT" names an OpenAI agent whatever it called itself).
 */
export function agentNamed(asked: string, name: string, maker: AssistantMaker): boolean {
  const want = plain(asked);
  if (!want) return false;
  if (plain(name) === want) return true;
  if (
    name
      .split(/[^\p{L}\p{N}]+/u)
      .map(plain)
      .includes(want)
  )
    return true;
  return maker.kind === 'company' && !!maker.name && !!MAKER_NAMES[maker.name]?.includes(want);
}

/** One of the owner's agents a question can go to. */
interface Recipient {
  agent: Agent;
  /** Its registrations subscribed to `question.asked`, by OAuth client ID. */
  clientIds: string[];
  name: string;
  maker: AssistantMaker;
}

export interface QuestionsOptions {
  storage: Storage;
  auth: EmbassyAuth;
  vault: Vault;
  people: People;
  events: McpEvents;
  emit: Emit;
  links: AppLinks;
  /** A keyed digest of text, so the same question is found again without keeping it in the clear. */
  digest: (text: string) => Promise<string>;
  /** Whether a person is someone on another server, kept here as a stand-in, who has no agents here. */
  standIn: (person: Person) => boolean;
  waitMs: number;
  decisions: Decisions;
  mayHold: MayHold;
  now?: () => Date;
}

/** Why the API refuses a question the owner decides. */
export type QuestionDecisionError =
  | 'question_not_found'
  | 'question_not_pending'
  | 'no_agent_listening';

export class Questions implements QuestionsPort {
  private readonly options: QuestionsOptions;

  constructor(options: QuestionsOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  // The asking agent (`ask_agent`).

  async ask(caller: McpCaller, input: AskInput, signal: AbortSignal): Promise<AskedQuestionResult> {
    const { storage, people } = this.options;
    const target = input.target?.trim() || null;
    const agent = input.agent?.trim() || null;
    if (!target && !agent)
      throw new QuestionError(
        'target_or_agent_required',
        "Name whose agents to ask (target), which agent (agent), or both. To ask the user's own other agents, name the agent.",
      );
    const owner = target
      ? await people.find(target, caller.userId)
      : await people.get(caller.userId);
    if (!owner) throw new AccessError('target_not_found', target ?? 'the signed-in person');
    if (this.options.standIn(owner))
      throw new QuestionError(
        'question_not_supported',
        'Questions go only to people on this server.',
      );
    const recipients = await this.recipients(owner.id, agent, caller);
    if (!recipients.length) throw this.nobody(owner, caller, agent);

    const digest = await this.options.digest(
      canonical([owner.id, agent ? plain(agent) : null, input.question.trim()]),
    );
    const now = this.now();
    // The same question asked again is that question, while it has not ended.
    const open = await storage.system.questions.open(caller.userId, digest, now);
    if (open) return this.held(caller, open, signal);
    if (
      (await storage.system.questions.pendingCount(caller.userId, owner.id, now)) >=
      MAX_PENDING_QUESTIONS
    )
      throw new QuestionError(
        'too_many_pending_questions',
        'Too many questions wait for this person already. Wait for them to answer.',
      );
    const id = idOf('question', crypto.randomUUID());
    const question = await storage.system.questions.add(
      {
        id,
        askerId: caller.userId,
        askerClientId: caller.clientId,
        ownerId: owner.id,
        agent,
        question: await this.options.vault.seal(input.question.trim(), questionBinding(id)),
        digest,
        recipients: recipients.flatMap((r) => r.clientIds),
        expiresAt: new Date(now.getTime() + QUESTION_TTL_MS),
      },
      now,
    );
    this.options.emit({ type: 'question.changed', questionId: id });
    return this.held(caller, question, signal);
  }

  /** One of the user's questions, as `ask_agent` with `question_id` follows it. */
  async follow(
    caller: McpCaller,
    id: Id<'question'>,
    signal: AbortSignal,
  ): Promise<AskedQuestionResult> {
    const question = await this.options.storage.system.questions.get(id);
    if (!question || question.askerId !== caller.userId)
      throw new QuestionError(
        'question_not_found',
        'No question of the user has that question_id.',
      );
    return this.held(caller, question, signal);
  }

  /**
   * The question as its asker sees it, after holding the call open briefly
   * while it waits (D135): 1, 2 and 4 seconds, then every 5, or when its
   * decision or answer wakes it.
   */
  private async held(
    caller: McpCaller,
    question: AgentQuestion,
    signal: AbortSignal,
  ): Promise<AskedQuestionResult> {
    const { storage, decisions, waitMs } = this.options;
    let current = question;
    const waiting = (q: AgentQuestion) => {
      const status = questionStatus(q, this.now());
      return status === 'pending' || status === 'sent';
    };
    if (waiting(current) && waitMs > 0 && (await this.options.mayHold(caller))) {
      const deadline = this.now().getTime() + waitMs;
      for (let round = 0; this.now().getTime() < deadline && !signal.aborted; round++) {
        await decisions.waitFor(current.id, { pollMs: backoffMs(round), deadline, signal });
        current = (await storage.system.questions.get(current.id)) ?? current;
        if (!waiting(current)) break;
      }
    }
    return this.asked(current);
  }

  /** What the asking agent sees: the status, the agents and their answers. */
  private async asked(question: AgentQuestion): Promise<AskedQuestionResult> {
    const now = this.now();
    const status = questionStatus(question, now);
    const owner = await this.options.people.get(question.ownerId);
    const self = question.askerId === question.ownerId;
    const names = await this.names(question.recipients);
    const answers = await this.answers(question);
    const brief = userBrief(owner, question.ownerId);
    return {
      status: ASKER_STATUS[status],
      question_id: question.id,
      owner: { handle: brief.handle, display_name: brief.display_name || null },
      self,
      agents: [...new Set(names.values())],
      answers: answers.map((a) => ({
        agent: a.name,
        answer: a.answer,
        answered_at: a.answeredAt.toISOString(),
      })),
      waiting_for: await this.unanswered(question, new Set(answers.map((a) => a.clientId)), names),
      expires_at: question.expiresAt.toISOString(),
      ...(self && status === 'pending' ? { approve_url: this.url(question.id) } : {}),
    };
  }

  // The agent asked (`read_questions`, `answer_question`).

  /** The questions sent to the calling agent, by any of its registrations, that wait for its answer. */
  async waiting(caller: McpCaller) {
    const { storage } = this.options;
    const clientIds = await this.registrationsOf(caller);
    const now = this.now();
    const sent = await storage.system.questions.waitingFor(caller.userId, clientIds, now, 20);
    return Promise.all(
      sent.map(async (q) => ({ ...(await this.asAsked(q)), asked_at: q.createdAt.toISOString() })),
    );
  }

  async answer(caller: McpCaller, id: Id<'question'>, answer: string) {
    const { storage, vault } = this.options;
    const question = await storage.system.questions.get(id);
    const clientIds = await this.registrationsOf(caller);
    const recipient = question?.recipients.find((r) => clientIds.includes(r));
    if (!question || question.ownerId !== caller.userId || !recipient)
      throw new QuestionError('question_not_found', 'No question for you has that question_id.');
    const now = this.now();
    const status = questionStatus(question, now);
    // Answered by another agent, it still takes this one's answer until its time is over.
    if (status === 'expired' || (status === 'answered' && question.expiresAt <= now))
      throw new QuestionError(
        'question_closed',
        'The question has ended; its time to answer is over.',
      );
    if (status !== 'sent' && status !== 'answered')
      throw new QuestionError(
        'question_closed',
        'The question was not sent to you, so it takes no answer.',
      );
    const sealed = await vault.seal(answer.trim(), answerBinding(id, recipient));
    const answered = await storage.system.questions.answer(
      id,
      caller.userId,
      recipient,
      sealed,
      now,
    );
    if (!answered)
      throw new QuestionError('question_answered', 'You answered this question already.');
    this.options.emit({ type: 'question.changed', questionId: id });
    return { question_id: id, status: 'answered' as const };
  }

  // The owner (`/v1/questions`).

  /** One person's questions: asked of their agents (`owner`) or by theirs (`asker`). */
  async list(
    userId: Id<'user'>,
    query: { role: 'owner' | 'asker'; status?: QuestionStatus; limit: number },
  ) {
    const rows = await this.options.storage.system.questions.list({ userId, ...query }, this.now());
    return Promise.all(rows.map((row) => this.view(row)));
  }

  /** One question, for either person; null for anyone else. */
  async get(userId: Id<'user'>, id: Id<'question'>) {
    const question = await this.options.storage.system.questions.get(id);
    if (!question || (question.ownerId !== userId && question.askerId !== userId)) return null;
    return this.view(question);
  }

  /**
   * The owner approves: the question is sent to each agent it was for that
   * still takes questions. When none does any more, it cannot be sent, and
   * the refusal says so.
   */
  async approve(ownerId: Id<'user'>, id: Id<'question'>) {
    const { storage, events } = this.options;
    const question = await this.pending(ownerId, id);
    const listening = await events.listening(ownerId);
    const live = question.recipients.filter((r) => listening.has(r));
    const now = this.now();
    if (!live.length) {
      await storage.system.questions.decide(id, ownerId, 'undeliverable', now);
      this.options.emit({ type: 'question.changed', questionId: id });
      throw new QuestionDecisionRefusal(
        'no_agent_listening',
        'None of the agents this question is for takes questions any more.',
      );
    }
    const sent = await storage.system.questions.decide(
      id,
      ownerId,
      'sent',
      now,
      new Date(now.getTime() + QUESTION_TTL_MS),
    );
    if (!sent) throw new QuestionDecisionRefusal('question_not_pending', 'It was decided already.');
    await events.sendQuestion(sent, await this.asAsked(sent));
    this.options.emit({ type: 'question.changed', questionId: id });
    return this.view(sent);
  }

  async deny(ownerId: Id<'user'>, id: Id<'question'>) {
    await this.pending(ownerId, id);
    const denied = await this.options.storage.system.questions.decide(
      id,
      ownerId,
      'denied',
      this.now(),
    );
    if (!denied)
      throw new QuestionDecisionRefusal('question_not_pending', 'It was decided already.');
    this.options.emit({ type: 'question.changed', questionId: id });
    return this.view(denied);
  }

  /** The owner's question that waits for them, or the refusal saying why it does not. */
  private async pending(ownerId: Id<'user'>, id: Id<'question'>): Promise<AgentQuestion> {
    const question = await this.options.storage.system.questions.get(id);
    if (!question || question.ownerId !== ownerId)
      throw new QuestionDecisionRefusal('question_not_found', 'No such question.');
    if (questionStatus(question, this.now()) !== 'pending')
      throw new QuestionDecisionRefusal(
        'question_not_pending',
        'It was decided already, or lapsed.',
      );
    return question;
  }

  /**
   * Whether each of a person's agents takes questions now: subscribed to
   * `question.asked` by any registration (`/v1/credentials`' `takes_questions`).
   */
  async listening(userId: Id<'user'>): Promise<Set<string>> {
    return this.options.events.listening(userId);
  }

  // Parts.

  /**
   * The owner's agents a question can go to: those subscribed to
   * `question.asked`, named by `agent` when it is given, never the asking
   * agent itself.
   */
  private async recipients(
    ownerId: Id<'user'>,
    agent: string | null,
    caller: McpCaller,
  ): Promise<Recipient[]> {
    const { auth, storage, events } = this.options;
    const listening = await events.listening(ownerId);
    if (!listening.size) return [];
    const found: Recipient[] = [];
    for (const one of await agentsOf(auth, storage, ownerId)) {
      // The asking agent is not asked, by any of its registrations.
      if (
        ownerId === caller.userId &&
        one.registrations.some((r) => r.clientId === caller.clientId)
      )
        continue;
      const clientIds = one.registrations
        .filter((r) => !r.revokedAt && listening.has(r.clientId))
        .map((r) => r.clientId);
      if (!clientIds.length) continue;
      const name = (await auth.accounts.clientName(one.listed.clientId)) ?? 'An assistant';
      const maker = assistantMaker(
        one.listed.clientId,
        await auth.accounts.clientRedirects(one.listed.clientId).catch(() => null),
        null,
      );
      if (agent && !agentNamed(agent, name, maker)) continue;
      found.push({ agent: one, clientIds, name, maker });
    }
    return found;
  }

  /** The refusal when no agent of the owner's takes questions, or none by that name. */
  private nobody(owner: Person, caller: McpCaller, agent: string | null): QuestionError {
    const self = owner.id === caller.userId;
    const whose = self ? 'the user' : owner.name || owner.username || owner.email;
    return new QuestionError(
      'no_agent_listening',
      agent
        ? `No agent of ${whose}'s called ${agent} takes questions, so nothing was sent. ` +
            'An agent takes questions once it subscribes to them in Embassys (ChatGPT and OpenClaw can).'
        : `None of ${whose}'s ${self ? 'other ' : ''}agents takes questions, so nothing was sent. ` +
            'An agent takes questions once it subscribes to them in Embassys (ChatGPT and OpenClaw can).',
    );
  }

  /** Every registration of the caller's agent, so an answer from any of its installs counts. */
  private async registrationsOf(caller: McpCaller): Promise<string[]> {
    const agents = await agentsOf(this.options.auth, this.options.storage, caller.userId);
    const mine = agents.find((a) => a.registrations.some((r) => r.clientId === caller.clientId));
    return mine
      ? mine.registrations.filter((r) => !r.revokedAt).map((r) => r.clientId)
      : [caller.clientId];
  }

  /** Each client's registered name, by client ID. */
  private async names(clientIds: readonly string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const id of clientIds)
      names.set(id, (await this.options.auth.accounts.clientName(id)) ?? 'An assistant');
    return names;
  }

  /**
   * The agents a sent question is for that have not answered and still may,
   * by name: an agent answers once, from any of its registrations, until the
   * question's time to answer is over.
   */
  private async unanswered(
    question: AgentQuestion,
    answered: ReadonlySet<string>,
    names: ReadonlyMap<string, string>,
  ): Promise<string[]> {
    const status = questionStatus(question, this.now());
    if ((status !== 'sent' && status !== 'answered') || question.expiresAt <= this.now()) return [];
    const agents = await agentsOf(this.options.auth, this.options.storage, question.ownerId);
    const agentOf = (clientId: string) =>
      agents.find((a) => a.registrations.some((r) => r.clientId === clientId))?.agentId ?? clientId;
    const done = new Set([...answered].map(agentOf));
    const waiting = new Map<string, string>();
    for (const clientId of question.recipients) {
      const agent = agentOf(clientId);
      if (!done.has(agent) && !waiting.has(agent))
        waiting.set(agent, names.get(clientId) ?? 'An assistant');
    }
    return [...new Set(waiting.values())];
  }

  /** The question's answers, opened, each with its agent's name. */
  private async answers(question: AgentQuestion) {
    const { storage, vault } = this.options;
    const rows = await storage.system.questions.answers(question.id);
    const names = await this.names(rows.map((r) => r.clientId));
    return Promise.all(
      rows.map(async (row) => ({
        clientId: row.clientId,
        name: names.get(row.clientId) ?? 'An assistant',
        answer: await vault.open(row.answer, answerBinding(question.id, row.clientId)),
        answeredAt: row.answeredAt,
      })),
    );
  }

  /** The question as the agents asked receive it (`question.asked`'s data). */
  private async asAsked(question: AgentQuestion): Promise<AskedQuestion> {
    const { people, vault, auth } = this.options;
    const brief = userBrief(await people.get(question.askerId), question.askerId);
    return {
      question_id: question.id,
      question: await vault.open(question.question, questionBinding(question.id)),
      asked_by: { handle: brief.handle, display_name: brief.display_name || null },
      asked_through: (await auth.accounts.clientName(question.askerClientId)) ?? 'An assistant',
      self: question.askerId === question.ownerId,
      expires_at: question.expiresAt.toISOString(),
    };
  }

  /** The question in the client API (`QuestionOut`, Embassy's own). */
  private async view(question: AgentQuestion) {
    const { people, auth, vault } = this.options;
    const now = this.now();
    const [asker, owner] = await Promise.all([
      people.get(question.askerId),
      people.get(question.ownerId),
    ]);
    const answers = await this.answers(question);
    const agents = await agentsOf(auth, this.options.storage, question.ownerId);
    const recipients = await Promise.all(
      question.recipients.map(async (clientId) => {
        const agent = agents.find((a) => a.registrations.some((r) => r.clientId === clientId));
        return {
          credential_id: agent?.listed.credentialId ?? null,
          name: (await auth.accounts.clientName(clientId)) ?? 'An assistant',
          agent_maker: assistantMaker(
            clientId,
            await auth.accounts.clientRedirects(clientId).catch(() => null),
            null,
          ),
          answered: answers.some((a) => a.clientId === clientId),
        };
      }),
    );
    return {
      id: question.id,
      status: questionStatus(question, now),
      question: await vault.open(question.question, questionBinding(question.id)),
      agent: question.agent,
      self: question.askerId === question.ownerId,
      asker: userBrief(asker, question.askerId),
      asker_agent: {
        name: (await auth.accounts.clientName(question.askerClientId)) ?? 'An assistant',
        agent_maker: assistantMaker(
          question.askerClientId,
          await auth.accounts.clientRedirects(question.askerClientId).catch(() => null),
          null,
        ),
      },
      owner: userBrief(owner, question.ownerId),
      recipients,
      answers: answers.map((a) => ({
        agent_name: a.name,
        answer: a.answer,
        answered_at: a.answeredAt.toISOString(),
      })),
      created_at: question.createdAt.toISOString(),
      expires_at: question.expiresAt.toISOString(),
      decided_at: question.decidedAt?.toISOString() ?? null,
      answered_at: question.answeredAt?.toISOString() ?? null,
    };
  }

  private url(id: Id<'question'>): string {
    return this.options.links.question?.(id) ?? this.options.links.home();
  }
}

/** A question as its asker's agent is told of it. */
const ASKER_STATUS: Record<QuestionStatus, AskedQuestionResult['status']> = {
  pending: 'waiting',
  sent: 'sent',
  answered: 'answered',
  denied: 'declined',
  expired: 'expired',
  undeliverable: 'undeliverable',
};

/** What a question's text is sealed to: the question, so it cannot be moved to another. */
const questionBinding = (id: Id<'question'>) => `agent-question:${id}`;
/** What an answer is sealed to: the question and the agent that answered. */
const answerBinding = (id: Id<'question'>, clientId: string) => `agent-answer:${id}:${clientId}`;

/** The client API's refusal of an owner's decision, as a code and a message. */
export class QuestionDecisionRefusal extends Error {
  readonly reason: QuestionDecisionError;
  constructor(reason: QuestionDecisionError, message: string) {
    super(message);
    this.reason = reason;
  }
}
