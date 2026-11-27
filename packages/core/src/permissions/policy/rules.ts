/**
 * What one approval covers, rule by rule (see `ApprovalRule`). Each kind of rule is one `RuleEngine`: how it reads a
 * call (`terms`), whether an approved permission covers a call (`covers`),
 * and what a request runs with when its owner previews it (`requestInput`).
 * The functions below pick the engine by `rule.match`; nothing else in the
 * core looks at a rule's kind.
 */
import {
  type ApprovalRule,
  type Capability,
  type Narrowing,
  parseSearch,
  searchImplies,
  wordsBegin,
} from '@embassys/connector-sdk';
import type { Permission, PermissionTerms } from '@embassys/storage';
import { canonical, digest } from '../../canonical.ts';
import { AccessError } from '../../errors.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A call's inputs as the rule sees them, and the scope a request for them asks. */
export interface CallTerms {
  /** The inputs to run, with an open time range resolved. */
  input: Record<string, unknown>;
  /** What a request for this call stores and approval covers: `inputs` or `scope`. */
  terms: PermissionTerms;
  /** The match key: equal for every ask of the same thing. */
  key: string;
}

/** How one kind of approval rule reads calls and matches them to what was approved. */
export interface RuleEngine<Rule extends ApprovalRule> {
  /**
   * The inputs a call runs with and the terms a request for it stores;
   * refuses inputs the rule cannot read (`invalid_input`).
   */
  terms(
    rule: Rule,
    input: Record<string, unknown>,
    now: Date,
  ): { input: Record<string, unknown>; terms: PermissionTerms };
  /**
   * Whether a permission's terms cover a call. Only what the rule reads: the
   * terms also hold what the owner added on approving and what it extends.
   */
  covers(rule: Rule, permission: Pick<Permission, 'terms'>, call: CallTerms): boolean;
  /** The inputs a request runs with when its owner previews it, from its terms. */
  requestInput(rule: Rule, terms: PermissionTerms): Record<string, unknown>;
}

type Engines = {
  [Match in ApprovalRule['match']]: RuleEngine<Extract<ApprovalRule, { match: Match }>>;
};

function instant(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()))
    throw new AccessError('invalid_input', `${field} is not a date-time`);
  return date;
}

function addresses(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return [
    ...new Set(
      list.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase()),
    ),
  ].sort();
}

const inputsOf = (terms: PermissionTerms) => terms.inputs ?? {};

/** Whether an approved input covers the one a call asks, the same or narrower (`Narrowing`, D248, D249). */
function narrows(how: Narrowing, approved: unknown, asked: unknown): boolean {
  if (canonical(approved ?? null) === canonical(asked ?? null)) return true;
  switch (how) {
    case 'optional':
      return approved === undefined;
    case 'words':
      return (
        typeof approved === 'string' && typeof asked === 'string' && wordsBegin(approved, asked)
      );
    case 'search':
      return (
        typeof approved === 'string' &&
        typeof asked === 'string' &&
        searchImplies(parseSearch(asked), parseSearch(approved))
      );
    // A day starting or ending a range: a later start, or an earlier end (D249).
    case 'from':
      return (
        approved === undefined ||
        (typeof approved === 'string' && typeof asked === 'string' && asked >= approved)
      );
    case 'to':
      return (
        approved === undefined ||
        (typeof approved === 'string' && typeof asked === 'string' && asked <= approved)
      );
  }
}

export const RULES: Engines = {
  /** Those exact inputs, in one canonical form, without the paging inputs it ignores. */
  exact: {
    terms(rule, input) {
      const kept = Object.fromEntries(
        Object.entries(input).filter(([k, v]) => v !== undefined && !rule.ignore?.includes(k)),
      );
      return { input, terms: { inputs: JSON.parse(canonical(kept)) as Record<string, unknown> } };
    },
    covers(rule, permission, call) {
      const approved = permission.terms.inputs ?? {};
      const asked = call.terms.inputs ?? {};
      const fields = new Set([...Object.keys(approved), ...Object.keys(asked)]);
      return [...fields].every((field) => {
        const how = rule.narrower?.[field];
        return how
          ? narrows(how, approved[field], asked[field])
          : canonical(approved[field] ?? null) === canonical(asked[field] ?? null);
      });
    },
    requestInput: (_rule, terms) => inputsOf(terms),
  },

  /**
   * A time range, open at either end. A read window: one call reads at
   * most `maxDays` from its start; the scope asked for stays the range the
   * call named. With `titles`, whether titles are shown is part of it.
   */
  window: {
    terms(rule, input, now) {
      const from = instant(input[rule.from], rule.from);
      const to = instant(input[rule.to], rule.to);
      if (from && to && !(from < to))
        throw new AccessError('invalid_input', 'from must be before to');
      const start = from ?? now;
      const last = new Date(start.getTime() + rule.maxDays * DAY_MS);
      const end = to && to < last ? to : last;
      if (!(start < end)) throw new AccessError('invalid_input', 'from must be before to');
      const range = { from: from?.toISOString() ?? null, to: to?.toISOString() ?? null };
      return {
        input: { ...input, [rule.from]: start.toISOString(), [rule.to]: end.toISOString() },
        terms: { scope: rule.titles ? { ...range, titles: input[rule.titles] !== false } : range },
      };
    },
    covers(rule, permission, call) {
      const scope = permission.terms.scope;
      if (!scope) return false;
      const start = new Date(call.input[rule.from] as string);
      const end = new Date(call.input[rule.to] as string);
      const low = instant(scope.from, 'from');
      const high = instant(scope.to, 'to');
      // Whether titles are shown must match exactly:
      // busy times never cover a call with titles, nor titles a busy-only call.
      if (rule.titles && (scope.titles !== false) !== (call.input[rule.titles] !== false))
        return false;
      return (!low || low <= start) && (!high || end <= high);
    },
    requestInput(rule, terms) {
      const inputs = inputsOf(terms);
      const scope = terms.scope;
      if (!scope) return inputs;
      return {
        ...inputs,
        ...(scope.from ? { [rule.from]: scope.from } : {}),
        ...(scope.to ? { [rule.to]: scope.to } : {}),
        ...(rule.titles ? { [rule.titles]: scope.titles !== false } : {}),
      };
    },
  },

  /** Writing to the addresses in the `to` input, each one approved. */
  recipients: {
    terms(rule, input) {
      const to = addresses(input[rule.to]);
      if (to.length === 0) throw new AccessError('invalid_input', `${rule.to} is required`);
      return { input, terms: { scope: { to } } };
    },
    covers(_rule, permission, call) {
      const allowed = permission.terms.scope?.to;
      const wanted = call.terms.scope?.to;
      if (!Array.isArray(allowed) || !Array.isArray(wanted)) return false;
      return wanted.length > 0 && wanted.every((a) => allowed.includes(a));
    },
    requestInput: (_rule, terms) => inputsOf(terms),
  },

  /** Adding events whose `from` and `to` fall inside the approved range. */
  event_window: {
    terms(rule, input) {
      const from = instant(input[rule.from], rule.from);
      const to = instant(input[rule.to], rule.to);
      if (!from || !to) throw new AccessError('invalid_input', 'from and to are required');
      if (!(from < to)) throw new AccessError('invalid_input', 'from must be before to');
      return { input, terms: { scope: { from: from.toISOString(), to: to.toISOString() } } };
    },
    covers(_rule, permission, call) {
      const scope = permission.terms.scope;
      const wanted = call.terms.scope;
      if (
        typeof scope?.from !== 'string' ||
        typeof scope.to !== 'string' ||
        typeof wanted?.from !== 'string' ||
        typeof wanted.to !== 'string'
      )
        return false;
      return (
        new Date(scope.from) <= new Date(wanted.from) && new Date(wanted.to) <= new Date(scope.to)
      );
    },
    requestInput: (_rule, terms) => inputsOf(terms),
  },
};

/** The engine for a rule's kind. */
export function ruleEngine<Rule extends ApprovalRule>(rule: Rule): RuleEngine<Rule> {
  return RULES[rule.match] as unknown as RuleEngine<Rule>;
}

/** How a capability's rule reads a call (see `ApprovalRule`). */
export async function callTerms(
  capability: Pick<Capability<unknown>, 'id' | 'approval'>,
  input: Record<string, unknown>,
  now: Date,
): Promise<CallTerms> {
  const rule = capability.approval.rule;
  const read = ruleEngine(rule).terms(rule, input, now);
  return { ...read, key: await digest(`${capability.id}\n${canonical(read.terms)}`) };
}

/** Whether an approved permission's terms cover a call (checked again just before it runs). */
export function covers(
  rule: ApprovalRule,
  permission: Pick<Permission, 'terms'>,
  call: CallTerms,
): boolean {
  try {
    return ruleEngine(rule).covers(rule, permission, call);
  } catch {
    return false;
  }
}

/**
 * The inputs a request runs with when its owner previews it: its own, or for
 * a time range, the range it asks and whether it shows titles.
 */
export function requestInput(
  capability: Pick<Capability<unknown>, 'approval'>,
  terms: PermissionTerms,
): Record<string, unknown> {
  const rule = capability.approval.rule;
  return ruleEngine(rule).requestInput(rule, terms);
}
