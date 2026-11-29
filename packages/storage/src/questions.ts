/** Questions one person's agent asks another person's agents, and their answers (D259). */
import type { Id } from './ids.ts';

/**
 * A question's status as stored: `pending` while its owner decides, `denied`
 * by them, `sent` to their agents once approved, `answered` once one of them
 * answered, and `undeliverable` when approved after every agent it was for
 * stopped taking questions. A `pending` or `sent` one read after `expiresAt`
 * has lapsed (`questionStatus`).
 */
export type StoredQuestionStatus = 'pending' | 'denied' | 'sent' | 'answered' | 'undeliverable';

/** A question's status as either person sees it: the stored one, or `expired` once it lapsed. */
export type QuestionStatus = StoredQuestionStatus | 'expired';

export interface AgentQuestion {
  id: Id<'question'>;
  /** The person whose agent asked. */
  askerId: Id<'user'>;
  /** The OAuth client ID of the agent that asked. */
  askerClientId: string;
  /** The person whose agents are asked, who approves it; the asker for their own agents. */
  ownerId: Id<'user'>;
  /** The agent asked for, as the asker named it ("ChatGPT"); null for every one that takes questions. */
  agent: string | null;
  /** The question, sealed by the vault and bound to the question's ID. */
  question: string;
  /** Who asks whom what, as one digest, so the same question asked again finds this one. */
  digest: string;
  /** The OAuth client IDs of the owner's agents it is for: those that took questions when it was asked. */
  recipients: string[];
  status: StoredQuestionStatus;
  /** When a waiting or sent question lapses unanswered. */
  expiresAt: Date;
  decidedAt: Date | null;
  /** When the first answer came. */
  answeredAt: Date | null;
  createdAt: Date;
}

/** A question as it is added. */
export type NewQuestion = Omit<AgentQuestion, 'status' | 'decidedAt' | 'answeredAt' | 'createdAt'>;

/** One agent's answer to a question it was sent. */
export interface QuestionAnswer {
  questionId: Id<'question'>;
  /** The OAuth client ID of the owner's agent that answered. */
  clientId: string;
  /** The answer, sealed by the vault and bound to the question and the agent. */
  answer: string;
  answeredAt: Date;
}

/** One person's questions: those asked of them (`owner`) or by their agents (`asker`). */
export interface QuestionQuery {
  role: 'owner' | 'asker';
  userId: Id<'user'>;
  /** Only those with this status now; left out, every one. */
  status?: QuestionStatus;
  limit: number;
}

export interface AgentQuestionStore {
  add(row: NewQuestion, now: Date): Promise<AgentQuestion>;
  get(id: Id<'question'>): Promise<AgentQuestion | null>;
  /**
   * The asker's newest question with this digest that has not ended: waiting,
   * sent or answered, and not lapsed. Null when there is none.
   */
  open(askerId: Id<'user'>, digest: string, now: Date): Promise<AgentQuestion | null>;
  /** How many of one asker's questions to one owner wait for that owner now. */
  pendingCount(askerId: Id<'user'>, ownerId: Id<'user'>, now: Date): Promise<number>;
  /** Waiting ones soonest to lapse first, the rest newest first; at most `limit`. */
  list(query: QuestionQuery, now: Date): Promise<AgentQuestion[]>;
  /**
   * The owner decides a question that waits for them and has not lapsed:
   * `sent` (then lapsing at `expiresAt`), `denied` or `undeliverable`. Null
   * when it does not wait for them.
   */
  decide(
    id: Id<'question'>,
    ownerId: Id<'user'>,
    status: 'sent' | 'denied' | 'undeliverable',
    now: Date,
    expiresAt?: Date,
  ): Promise<AgentQuestion | null>;
  /**
   * Keeps one recipient's answer to a sent question that has not lapsed; the
   * first marks it answered. Null when it takes none from that agent: not
   * sent, lapsed, not one of its recipients, or that agent answered already.
   */
  answer(
    id: Id<'question'>,
    ownerId: Id<'user'>,
    clientId: string,
    sealed: string,
    now: Date,
  ): Promise<AgentQuestion | null>;
  /** Its answers, first first. */
  answers(id: Id<'question'>): Promise<QuestionAnswer[]>;
  /**
   * The owner's sent questions any of `clientIds` may still answer: sent or
   * answered, not lapsed, and not yet answered by every one of them that it
   * was for. Oldest first, at most `limit`.
   */
  waitingFor(
    ownerId: Id<'user'>,
    clientIds: readonly string[],
    now: Date,
    limit: number,
  ): Promise<AgentQuestion[]>;
}

/** A question's status at `now`: a waiting or sent one past its time has lapsed. */
export function questionStatus(question: AgentQuestion, now: Date): QuestionStatus {
  return (question.status === 'pending' || question.status === 'sent') && question.expiresAt <= now
    ? 'expired'
    : question.status;
}
