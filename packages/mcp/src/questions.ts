/**
 * Questions one person's agent asks another person's agents, or the user's
 * own other agents (D259): what the server does for each, as a port the
 * tools in `tools/questions.ts` call. Who may ask whom, the approval and
 * sending a question to the agents that subscribed to `question.asked` are
 * the server's (`apps/server/src/questions.ts`).
 */
import type { Id } from '@embassys/storage';
import type { McpCaller } from './tools/tool.ts';

/** What `ask_agent` asks: the question, and whose agents (`target`), which ones (`agent`), or both. */
export interface AskInput {
  question: string;
  target: string | null;
  agent: string | null;
}

/** A question as the agent that asked it sees it. */
export interface AskedQuestionResult {
  /**
   * `waiting` for its owner to approve it, `sent` to their agents and
   * waiting for an answer, `answered`, `declined` by its owner, `expired`
   * unanswered, or `undeliverable` when approved after the agents it was for
   * stopped taking questions.
   */
  status: 'waiting' | 'sent' | 'answered' | 'declined' | 'expired' | 'undeliverable';
  question_id: string;
  /** Whose agents are asked. */
  owner: { handle: string; display_name: string | null };
  /** Whether they are the user's own agents. */
  self: boolean;
  /** The agents it is for, by the names they registered. */
  agents: string[];
  /** Each agent's answer, first first. */
  answers: { agent: string; answer: string; answered_at: string }[];
  /**
   * The agents it was sent to that have not answered yet and still may, by
   * name: empty before it is sent, once every one answered and once its time
   * to answer is over.
   */
  waiting_for: string[];
  expires_at: string;
  /** Where the user approves their own question; only for their own. */
  approve_url?: string;
}

/** A question sent to the calling agent that waits for its answer. */
export interface WaitingQuestion {
  question_id: string;
  question: string;
  asked_by: { handle: string; display_name: string | null };
  asked_through: string;
  self: boolean;
  asked_at: string;
  expires_at: string;
}

export interface QuestionsPort {
  /** Asks, or finds the same question the user asked before, and waits briefly for an answer. */
  ask(caller: McpCaller, input: AskInput, signal: AbortSignal): Promise<AskedQuestionResult>;
  /** One of the user's questions, waited for briefly while it has no answer. */
  follow(
    caller: McpCaller,
    questionId: Id<'question'>,
    signal: AbortSignal,
  ): Promise<AskedQuestionResult>;
  /** Keeps the calling agent's answer to a question sent to it. */
  answer(
    caller: McpCaller,
    questionId: Id<'question'>,
    answer: string,
  ): Promise<{ question_id: string; status: 'answered' }>;
  /** The questions sent to the calling agent that wait for its answer, oldest first. */
  waiting(caller: McpCaller): Promise<WaitingQuestion[]>;
}

/** A refusal with a code the tool answers, such as `no_agent_listening`. */
export class QuestionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
