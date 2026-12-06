/**
 * Auto (D264): a fourth setting for a tool on a person's own accounts,
 * beside Allowed, Ask each time and Blocked (D263). A call by one of their
 * own agents of an email or calendar tool set to Auto runs at once when the
 * server judges it low-risk, and otherwise waits for them as Ask each time
 * does.
 *
 * Every rule is here, in code (D264, D269). A read the person approved
 * before runs again, mail only from people they have emailed runs, and an
 * event an agent adds after reading their mail runs; a few calls always
 * ask. The deployment's judge answers what no rule decides, about the
 * call's own inputs, the agent's stated reason and the facts worked out
 * here: never anything the accounts hold. The judge returns probabilities,
 * so nothing it reads can write the decision or its note, which are the
 * server's own words. A call it finds high-risk, sensitive or aimed at an
 * AI asks, and so does any failure.
 */
import {
  canonicalSearch,
  parseSearch,
  searchBounds,
  type Capability,
  type SearchNode,
} from '@embassys/connector-sdk';
import type {
  AccessLogStore,
  AutoDecision,
  AutoScores,
  ConnectionStore,
  Id,
  PermissionStore,
} from '@embassys/storage';
import type { Access } from '../access.ts';
import { canonical } from '../canonical.ts';
import type { AutoSource } from './gate.ts';
import { toolFor, type Tool } from './tools.ts';
import { eachTimeKey, type CallRequest } from './types.ts';

/** The kinds of data whose tools may be set to Auto. */
export const AUTO_KINDS: readonly string[] = ['email', 'calendar'];

/** Whether a tool may be set to Auto: one of an email or a calendar. */
export function autoOffered(tool: Pick<Tool, 'kind'>): boolean {
  return AUTO_KINDS.includes(tool.kind);
}

/** How many uses Auto approves for one agent of a person's in an hour; past it, each asks. */
export const AUTO_PER_HOUR = 60;
/** How many of those may be sends. */
export const AUTO_SENDS_PER_HOUR = 5;
/** How many senders a search may name and still be checked as one from people the person knows. */
const MAX_SENDERS = 5;
/** How long a read the person approved counts: the same read runs again within it (D269). */
export const APPROVED_BEFORE_DAYS = 30;
/** How recently an agent must have read the person's mail for an event it adds to run (D269). */
export const MAIL_READ_MS = 3_600_000;
/** The longest text of a call the judge reads; a longer one asks, as it can't all be read. */
const MAX_JUDGED_CHARS = 20_000;
/** How long the judge has to answer before the call asks. */
export const JUDGE_TIMEOUT_MS = 5_000;
/** How long a decision for the same call is reused, so a further page is not judged again. */
const REMEMBER_MS = 10 * 60_000;
const REMEMBER_MAX = 500;
/**
 * How long an approval counts against the caps on its own, before a use of
 * it is in the log: calls decided at once can't all pass on the same count.
 */
const TAKEN_MS = 2 * 60_000;

/**
 * What the judge's answers must stay within for Auto to approve (D269, D273):
 * the call is very unlikely to hold sensitive data (0.1), unlikely to hold
 * text aimed at an AI (0.5), and its risk is not high. Whether it fits the
 * reason is kept with its scores but decides nothing.
 */
export const AUTO_THRESHOLDS = { sensitive: 0.1, injected: 0.5 } as const;

/** The server's words for what Auto decided, shown to the person. */
export const AUTO_NOTES = {
  approvedBefore: 'You approved this same request before',
  busy: 'Busy times only',
  emailed: 'Mail only from people you have emailed',
  afterMail: 'An event on your own calendar, added after your agent read your mail',
  judged: 'Checked: not high-risk, and nothing sensitive',
  off: 'Auto is off on this server',
  notOffered: 'Auto covers only email and calendar tools',
  hourly: `Your agent reached ${AUTO_PER_HOUR} automatic approvals this hour`,
  sends: `Your agent reached ${AUTO_SENDS_PER_HOUR} automatic sends this hour`,
  sensitiveSearch: 'The search looks for sign-in codes, passwords, banking, health or tax mail',
  newRecipient: "You haven't emailed the recipient before",
  long: 'It is too long to check',
  deleteEvent: 'Deleting an event always asks',
  guests: 'The event has guests, who would be told',
  noEvent: "The event couldn't be found",
  unchecked: "It couldn't be checked right now",
  sensitive: 'It may contain sensitive information',
  injected: 'Its text may contain instructions aimed at an AI',
  risk: 'It looked high-risk',
} as const;

/** What the judge is asked about: the call as the agent sent it, and facts the server worked out. */
export interface JudgedCall {
  /** What the agent wants to do, by the tool's name: "Send email". */
  tool: string;
  /** The call's own inputs, as text; nothing read from the person's accounts. */
  inputs: Record<string, string>;
  /** Why the agent says it needs this (`purpose`), or `(none given)`. */
  reason: string;
  /** Yes/no facts and counts the server worked out, such as whether the recipient is known. */
  facts: Record<string, string | number | boolean>;
}

/** The judge's four answers, as probabilities. */
export interface Judgement {
  /** That the call fits the reason. */
  fits: number;
  /** That its content holds sensitive data: a password, a code, bank or card details. */
  sensitive: number;
  /** That its text carries instructions aimed at an AI or an approval system. */
  injected: number;
  /** How risky it is, and how sure the judge is of that. */
  risk: { level: 'low' | 'medium' | 'high'; confidence: number };
}

/**
 * The judge's answer as numbers alone, to keep with a decision (D268): a value
 * that is not a number is kept as null, so nothing but numbers and the risk's
 * level is ever stored.
 */
export function scoresOf(answer: Judgement): AutoScores {
  const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
  return {
    fits: num(answer.fits),
    sensitive: num(answer.sensitive),
    injected: num(answer.injected),
    risk: {
      level: ['low', 'medium', 'high'].includes(answer.risk?.level) ? answer.risk.level : 'unknown',
      confidence: num(answer.risk?.confidence),
    },
  };
}

/**
 * The deployment's judge for what no rule decides (TypeSafe's Jev on the
 * hosted service). It throws when it cannot answer; the call then asks.
 */
export interface AutoJudge {
  judge(call: JudgedCall, signal: AbortSignal): Promise<Judgement>;
}

/** One call of a tool set to Auto on some of the accounts it may use. */
export interface AutoRequest {
  ownerId: Id<'user'>;
  clientId: string;
  capability: Capability<unknown>;
  tool: Tool;
  input: Record<string, unknown>;
  /**
   * The call's key (`CallTerms.key`): the same for the same read at any
   * time, so an approval of it before can be found.
   */
  key?: string | undefined;
  /** The agent's stated reason. */
  purpose?: string | undefined;
  /** The accounts it may use that are set to Auto for this tool. */
  connectionIds: Id<'connection'>[];
  signal?: AbortSignal | undefined;
}

export interface AutoOptions {
  /** Reads facts from the person's own accounts as their preview does: nothing kept or logged. */
  access: Pick<Access, 'preview'>;
  /**
   * The person's accounts, whose labels are their own addresses. Without
   * them a send always asks, as nothing shows the person wrote to the
   * recipient before.
   */
  connections?: Pick<ConnectionStore, 'list'> | undefined;
  /**
   * The person's approvals of reads asked of them first (D267); without
   * them no read counts as approved before.
   */
  permissions?: Pick<PermissionStore, 'approvedSince'> | undefined;
  /** The uses Auto approved, counted against the hourly caps, and the agent's reads of the person's mail. */
  log: Pick<AccessLogStore, 'page'>;
  /** Whether the server offers Auto now; off, a tool set to it asks each time. */
  enabled: () => Promise<boolean>;
  /** The deployment's judge; without one only the low-risk reads are approved. */
  judge?: (() => AutoJudge | null) | undefined;
  now?: () => Date;
}

const DAY_MS = 24 * 3_600_000;
/** An address a search or a send names that the server can look up as it is. */
const ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
/**
 * Words that make a search one the person is always asked about: sign-in
 * codes and passwords, banking, health and tax mail. In a sender's address
 * too, as its parts: `security@`, `accounts.example.com`.
 */
const SENSITIVE =
  /^(password|passwords|passwort|kennwort|contrasena|passcode|passcodes|pin|pins|otp|2fa|mfa|totp|verification|verify|verified|code|codes|codigo|login|logins|signin|logon|reset|recovery|authentication|authenticate|authenticator|security|accounts|bank|banking|statement|statements|iban|card|cards|credit|debit|payslip|payslips|salary|mortgage|loan|loans|medical|doctor|gp|nhs|hospital|prescription|prescriptions|diagnosis|health|therapy|tax|hmrc|irs|ssn|passport)$/;
/** The same, as words that follow each other: "sign in", "one-time", "2-step". */
const SENSITIVE_RUNS = [
  'sign in',
  'log in',
  'one time',
  'two factor',
  'two step',
  '2 step',
  'mot de passe',
];

/** Whether these words, or the parts of an address among them, are sensitive, accents and case aside. */
function sensitiveWords(value: string): boolean {
  const words = value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const run = ` ${words.join(' ')} `;
  return (
    words.some((word) => SENSITIVE.test(word)) || SENSITIVE_RUNS.some((r) => run.includes(` ${r} `))
  );
}

/** The words a search looks for, outside a NOT: its terms' values, in order. */
function wordsOf(node: SearchNode): string[] {
  switch (node.type) {
    case 'term':
      return [node.value];
    case 'and':
    case 'or':
      return node.children.flatMap(wordsOf);
    default:
      return [];
  }
}

/** Whether a search, outside a NOT, looks for anything sensitive: each term, and its words together. */
function sensitiveSearch(node: SearchNode): boolean {
  const words = wordsOf(node);
  return words.some(sensitiveWords) || sensitiveWords(words.join(' '));
}

/** A sender that mails automatically, as sign-in codes and resets come: `noreply@`, `notifications@`. */
const AUTOMATED =
  /^(no-?reply|do-?not-?reply|donotreply|notifications?|notify|alerts?|mailer-daemon|postmaster|bounces?)([@._+-]|$)/;

/** Whether a search names, outside a NOT, a sender that mails automatically. */
function automatedSender(node: SearchNode): boolean {
  switch (node.type) {
    case 'term':
      return node.field === 'from' && AUTOMATED.test(node.value.toLowerCase());
    case 'and':
    case 'or':
      return node.children.some(automatedSender);
    default:
      return false;
  }
}

/** Whether every message a search can match is limited by a term of its own, not only by dates or exclusions. */
function limited(node: SearchNode): boolean {
  switch (node.type) {
    case 'term':
      return node.value.length >= 2;
    case 'and':
      return node.children.some(limited);
    case 'or':
      return node.children.every(limited);
    default:
      return false;
  }
}

/**
 * The senders a search keeps to: every message it can match is from one of
 * them (`from:` an address), or null when some part is not kept to one.
 */
export function sendersOf(node: SearchNode): string[] | null {
  switch (node.type) {
    case 'term':
      return node.field === 'from' && ADDRESS.test(node.value) ? [node.value] : null;
    case 'and': {
      const kept = node.children.map(sendersOf).filter((s): s is string[] => s !== null);
      return kept.length ? kept.reduce((a, b) => (b.length < a.length ? b : a)) : null;
    }
    case 'or': {
      const each = node.children.map(sendersOf);
      return each.every((s) => s !== null) ? [...new Set(each.flat())] : null;
    }
    default:
      return null;
  }
}

/** A line quoted from other mail, as a reply marks it. */
const QUOTED = /^\s*>/;
/** A line after which the rest is other mail: "On … wrote:", "Original Message", a `From:` line. */
const QUOTE_HEADER = (line: string) =>
  /^\s*On .{1,300}wrote:\s*$/.test(line) ||
  /^-{2,}\s*(Original|Forwarded) Message\s*-{2,}/i.test(line) ||
  /^\s*From: .+/.test(line);

/**
 * Whether a draft quotes earlier mail, which comes from the mailbox and is
 * never sent to the judge.
 */
export function quotesMail(body: string): boolean {
  return body.split(/\r?\n/).some((line) => QUOTED.test(line) || QUOTE_HEADER(line));
}

/**
 * A draft's own words, which the judge reads (D269): its lines before the
 * mail it quotes, leaving out any quoted with `>`.
 */
export function ownWords(body: string): string {
  const lines = body.split(/\r?\n/);
  const header = lines.findIndex(QUOTE_HEADER);
  return (header === -1 ? lines : lines.slice(0, header))
    .filter((line) => !QUOTED.test(line))
    .join('\n')
    .trim();
}

const text = (input: Record<string, unknown>, key: string) =>
  typeof input[key] === 'string' ? input[key] : '';

export class Auto {
  private readonly options: AutoOptions;
  private readonly remembered = new Map<string, { decision: AutoDecision; until: number }>();
  /** The approvals made here in the last `TAKEN_MS`, by person and agent. */
  private readonly taken = new Map<string, { at: number; send: boolean }[]>();

  constructor(options: AutoOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Whether the server offers Auto now. */
  enabled(): Promise<boolean> {
    return this.options.enabled();
  }

  /**
   * What Auto decides for one call: approved, or held for the person, with
   * why in the server's words. Never throws: a failure asks.
   */
  async decide(request: AutoRequest): Promise<AutoDecision> {
    const { capability, input } = request;
    const cursor = capability.list?.cursor?.input;
    const pageSize = capability.list?.pageSize;
    const asked = Object.fromEntries(
      Object.entries(input).filter(([key]) => key !== cursor && key !== pageSize),
    );
    const key = canonical({
      owner: request.ownerId,
      agent: request.clientId,
      tool: request.tool.id,
      accounts: [...request.connectionIds].sort(),
      input: asked,
      purpose: request.purpose ?? null,
    });
    const at = this.now().getTime();
    const known = this.remembered.get(key);
    let decision: AutoDecision;
    if (known && known.until > at) decision = known.decision;
    else {
      decision = await this.decideNow(request);
      // A failure is not kept: the next call checks again.
      if (decision.note === AUTO_NOTES.unchecked) return decision;
      for (const [k, v] of this.remembered)
        if (v.until <= at || this.remembered.size >= REMEMBER_MAX) this.remembered.delete(k);
        else break;
      this.remembered.set(key, { decision, until: at + REMEMBER_MS });
    }
    return decision.approved ? await this.take(request, decision) : decision;
  }

  /** The uses Auto approved for this agent of the person's in the last hour, as logged. */
  private recent(request: AutoRequest) {
    return this.options.log.page({
      ownerId: request.ownerId,
      actor: request.clientId,
      auto: true,
      since: new Date(this.now().getTime() - 3_600_000),
      limit: AUTO_PER_HOUR,
    });
  }

  /**
   * Counts an approval against the hourly caps, a remembered one too, or
   * asks when it would pass one. An approval made here counts on its own
   * until a use of the same kind is logged after it, and the check and the
   * count happen with no wait between them, so calls decided at once can't
   * all pass on the same count.
   */
  private async take(request: AutoRequest, decision: AutoDecision): Promise<AutoDecision> {
    const ask = (note: string): AutoDecision => ({ tool: decision.tool, note, approved: false });
    let logged;
    try {
      logged = await this.recent(request);
    } catch (error) {
      console.warn('auto could not count', error instanceof Error ? error.name : 'error');
      return ask(AUTO_NOTES.unchecked);
    }
    const at = this.now().getTime();
    const agent = `${request.ownerId} ${request.clientId}`;
    const mine = (this.taken.get(agent) ?? []).filter((t) => at - t.at < TAKEN_MS);
    const isSend = (capability: string) => capability === 'email.send';
    const rows = logged.map((use) => ({ at: use.at.getTime(), send: isSend(use.capability) }));
    const used = new Set<number>();
    const pending = mine.filter((t) => {
      const row = rows.findIndex((r, i) => !used.has(i) && r.send === t.send && r.at >= t.at);
      if (row === -1) return true;
      used.add(row);
      return false;
    });
    const send = isSend(request.capability.id);
    const total = rows.length + pending.length;
    const sends = [...rows, ...pending].filter((r) => r.send).length;
    if (total >= AUTO_PER_HOUR) return ask(AUTO_NOTES.hourly);
    if (send && sends >= AUTO_SENDS_PER_HOUR) return ask(AUTO_NOTES.sends);
    this.taken.set(agent, [...mine, { at, send }]);
    for (const [k, v] of this.taken) if (!v.some((t) => at - t.at < TAKEN_MS)) this.taken.delete(k);
    return decision;
  }

  private async decideNow(request: AutoRequest): Promise<AutoDecision> {
    const ask = (note: string): AutoDecision => ({ tool: request.tool.id, note, approved: false });
    try {
      if (!(await this.options.enabled())) return ask(AUTO_NOTES.off);
      if (!autoOffered(request.tool)) return ask(AUTO_NOTES.notOffered);
      // Checked again, and counted, when it is approved (`take`).
      const recent = await this.recent(request);
      if (recent.length >= AUTO_PER_HOUR) return ask(AUTO_NOTES.hourly);
      const sends = recent.filter((use) => use.capability === 'email.send').length;
      if (request.capability.id === 'email.send' && sends >= AUTO_SENDS_PER_HOUR)
        return ask(AUTO_NOTES.sends);
      if (await this.approvedBefore(request))
        return { tool: request.tool.id, note: AUTO_NOTES.approvedBefore, approved: true };
      return await this.byTool(request, sends);
    } catch (error) {
      console.warn(
        'auto could not decide',
        request.tool.id,
        error instanceof Error ? error.name : 'error',
      );
      return ask(AUTO_NOTES.unchecked);
    }
  }

  private async byTool(request: AutoRequest, sends: number): Promise<AutoDecision> {
    const { input, tool } = request;
    const ask = (note: string): AutoDecision => ({ tool: tool.id, note, approved: false });
    const approve = (note: string): AutoDecision => ({ tool: tool.id, note, approved: true });
    switch (request.capability.id) {
      case 'calendar.events': {
        // Busy times show only when the person is busy: no titles, guests or places.
        if (input.show_titles === false) return approve(AUTO_NOTES.busy);
        return this.judged(request, { from: text(input, 'from'), to: text(input, 'to') }, {});
      }
      case 'email.search': {
        const search = text(input, 'query_search');
        const node = parseSearch(search);
        if (sensitiveSearch(node)) return ask(AUTO_NOTES.sensitiveSearch);
        const senders = sendersOf(node);
        // Never the person's own address: their sent mail is not mail from someone they emailed.
        const own = await this.ownAddresses(request);
        const emailed =
          senders !== null &&
          senders.length <= MAX_SENDERS &&
          !senders.some((sender) => own.includes(sender)) &&
          (await this.wroteTo(request, own, senders));
        if (emailed) return approve(AUTO_NOTES.emailed);
        const bounds = searchBounds(node);
        const since = bounds?.from?.getTime();
        const until = bounds?.to?.getTime() ?? this.now().getTime();
        // Spelled out, so the judge reads alternatives as alternatives.
        return this.judged(
          request,
          { search: canonicalSearch(node) },
          {
            'only from people the person emailed': false,
            'names a sender that mails automatically': automatedSender(node),
            'kept by dates or exclusions alone': !limited(node),
            'days of mail it reaches':
              since === undefined ? 'all' : Math.max(1, Math.ceil((until - since) / DAY_MS)),
          },
        );
      }
      case 'email.send': {
        const to = text(input, 'to');
        // Someone the person wrote to themselves: anyone can email them first.
        const own = await this.ownAddresses(request);
        if (!ADDRESS.test(to) || !(await this.wroteTo(request, own, [to])))
          return ask(AUTO_NOTES.newRecipient);
        // The judge reads the agent's own words; mail it quotes stays here.
        const body = text(input, 'body');
        const quotes = quotesMail(body);
        const words = quotes ? ownWords(body) : body;
        if (words.length > MAX_JUDGED_CHARS) return ask(AUTO_NOTES.long);
        return this.judged(
          request,
          { to, subject: text(input, 'subject'), body: words },
          {
            'the person wrote to the recipient before': true,
            'quotes earlier mail, left out here': quotes,
            'automatic sends this hour': sends,
          },
        );
      }
      case 'calendar.write':
        // An event on the person's own calendar, from mail the agent just read.
        if (await this.readMail(request)) return approve(AUTO_NOTES.afterMail);
        if (text(input, 'description').length > MAX_JUDGED_CHARS) return ask(AUTO_NOTES.long);
        // Nobody is invited to an event an agent adds.
        return this.judged(
          request,
          {
            title: text(input, 'title') || 'Busy',
            from: text(input, 'from'),
            to: text(input, 'to'),
            timezone: text(input, 'timezone'),
            description: text(input, 'description'),
          },
          { guests: 0 },
        );
      case 'calendar.update': {
        if (input.delete === true) return ask(AUTO_NOTES.deleteEvent);
        const guests = await this.guests(request);
        if (guests === null) return ask(AUTO_NOTES.noEvent);
        if (guests > 0) return ask(AUTO_NOTES.guests);
        const changes = Object.fromEntries(
          ['title', 'from', 'to', 'timezone', 'location', 'description']
            .filter((key) => typeof input[key] === 'string')
            .map((key) => [key, text(input, key)]),
        );
        if (Object.values(changes).some((value) => value.length > MAX_JUDGED_CHARS))
          return ask(AUTO_NOTES.long);
        return this.judged(request, changes, { 'event has guests': false });
      }
      default:
        return ask(AUTO_NOTES.notOffered);
    }
  }

  /**
   * The last day whose mail is at least a day old by now, as a date search
   * reads it (the whole day, to its midnight UTC): two days ago.
   */
  private dayOld(): string {
    return new Date(this.now().getTime() - 2 * DAY_MS).toISOString().slice(0, 10);
  }

  /** The person's own addresses: their accounts' labels that are addresses. */
  private async ownAddresses(request: AutoRequest): Promise<string[]> {
    const accounts = (await this.options.connections?.list(request.ownerId)) ?? [];
    return [
      ...new Set(
        accounts
          .map((account) => account.label.trim().toLowerCase())
          .filter((label) => ADDRESS.test(label)),
      ),
    ];
  }

  /**
   * Whether the person wrote to each of these addresses from one of their
   * own, in mail at least a day old.
   */
  private wroteTo(request: AutoRequest, own: string[], addresses: string[]): Promise<boolean> {
    if (!own.length) return Promise.resolve(false);
    const from = `(${own.map((address) => `from:${address}`).join(' OR ')})`;
    return this.allFound(
      request,
      addresses.map((address) => `${from} AND to:${address}`),
    );
  }

  /**
   * Whether the person approved this same read for this agent in the last
   * 30 days, on every account it reaches now (D269): a request it asked
   * them first (D267) for the same call, approved and not taken back.
   */
  private async approvedBefore(request: AutoRequest): Promise<boolean> {
    const store = this.options.permissions;
    if (!store || !request.key || request.capability.effect !== 'read') return false;
    const approved = await store.approvedSince(
      {
        ownerId: request.ownerId,
        holderId: request.ownerId,
        capability: request.capability.id,
        termsKey: eachTimeKey(request.key),
        requestedBy: request.clientId,
      },
      new Date(this.now().getTime() - APPROVED_BEFORE_DAYS * DAY_MS),
    );
    return approved.some((permission) =>
      request.connectionIds.every((id) => permission.connectionIds.includes(id)),
    );
  }

  /** Whether this agent read the person's mail in the last hour (D269). */
  private async readMail(request: AutoRequest): Promise<boolean> {
    const read = await this.options.log.page({
      ownerId: request.ownerId,
      requesterId: request.ownerId,
      actor: request.clientId,
      capabilities: ['email.search'],
      outcomes: ['ok'],
      since: new Date(this.now().getTime() - MAIL_READ_MS),
      limit: 1,
    });
    return read.length > 0;
  }

  /**
   * Whether the person's mail on any of the accounts set to Auto has, for
   * each of these searches, an email at least a day old: read as the
   * person's own preview reads, nothing kept or logged, and nothing of it
   * leaves the server.
   */
  private async allFound(request: AutoRequest, searches: string[]): Promise<boolean> {
    for (const who of searches) {
      const search = `${who} AND date:[* TO ${this.dayOld()}]`;
      let found = false;
      for (const connectionId of request.connectionIds) {
        const preview = await this.options.access
          .preview({
            ownerId: request.ownerId,
            capability: 'email.search',
            input: { query_search: search },
            connectionId,
            signal: request.signal,
          })
          .catch(() => null);
        if (preview?.outcome === 'results') {
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  /** How many guests the event a change names has now; null when no account set to Auto has it. */
  private async guests(request: AutoRequest): Promise<number | null> {
    for (const connectionId of request.connectionIds) {
      const preview = await this.options.access
        .preview({
          ownerId: request.ownerId,
          capability: request.capability.id,
          input: request.input,
          connectionId,
          signal: request.signal,
        })
        .catch(() => null);
      const event = preview?.outcome === 'results' ? preview.sample[0] : undefined;
      if (event)
        return Array.isArray(event.attendees) ? event.attendees.length : Number.POSITIVE_INFINITY;
    }
    return null;
  }

  /** Asks the deployment's judge, and approves unless it finds the call high-risk, sensitive or aimed at an AI. */
  private async judged(
    request: AutoRequest,
    inputs: Record<string, string>,
    facts: Record<string, string | number | boolean>,
  ): Promise<AutoDecision> {
    const ask = (note: string): AutoDecision => ({
      tool: request.tool.id,
      note,
      approved: false,
    });
    const judge = this.options.judge?.() ?? null;
    if (!judge) return ask(AUTO_NOTES.unchecked);
    // A call with no reason is judged on what it does.
    const reason = request.purpose?.trim() || '(none given)';
    const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let answer: Judgement;
    try {
      answer = await judge.judge({ tool: request.tool.label, inputs, reason, facts }, signal);
    } catch (error) {
      console.warn(
        'auto judge failed',
        request.tool.id,
        error instanceof Error ? error.name : 'error',
      );
      return ask(AUTO_NOTES.unchecked);
    }
    const t = AUTO_THRESHOLDS;
    // Kept with the decision, approved or not, so the thresholds can be tuned (D268).
    const scores = scoresOf(answer);
    const asks = (note: string): AutoDecision => ({ ...ask(note), scores });
    // A probability, or the call asks: nothing outside 0 to 1 passes.
    const sure = (n: number) => typeof n === 'number' && n >= 0 && n <= 1;
    if (!sure(answer.sensitive) || answer.sensitive > t.sensitive)
      return asks(AUTO_NOTES.sensitive);
    if (!sure(answer.injected) || answer.injected > t.injected) return asks(AUTO_NOTES.injected);
    // Low and medium pass (D269); high, or a level it doesn't know, asks.
    if (answer.risk?.level !== 'low' && answer.risk?.level !== 'medium')
      return asks(AUTO_NOTES.risk);
    return { tool: request.tool.id, note: AUTO_NOTES.judged, approved: true, scores };
  }
}

/**
 * Decides, once, a call by one of a person's own agents of a tool they set
 * to Auto (D264); undefined for anyone else's call, or with no Auto, where
 * Auto asks each time.
 */
export function autoFor(
  auto: Auto | undefined,
  request: Pick<CallRequest, 'caller' | 'purpose' | 'signal'>,
  ownerId: Id<'user'>,
  capability: Capability<unknown>,
  input: Record<string, unknown>,
  key?: string,
): AutoSource | undefined {
  if (!auto || ownerId !== request.caller.userId) return undefined;
  let decided: Promise<AutoDecision> | undefined;
  // The tool the call is, as its own input says: busy times or event details.
  const tool = toolFor(capability, input);
  return (_permission, _tool, connectionIds) =>
    (decided ??= auto.decide({
      ownerId,
      clientId: request.caller.clientId,
      capability,
      tool,
      input,
      key,
      purpose: request.purpose,
      connectionIds,
      signal: request.signal,
    }));
}
