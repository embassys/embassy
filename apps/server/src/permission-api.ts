/**
 * Requests and permissions in the client API's shapes: `RequestOut`,
 * `GrantOut` and the items of `GET /v1/access` (`contracts/openapi.json`).
 *
 * One row is a request while it is asked (pending, denied, withdrawn, or
 * expired unanswered) and a grant once approved (active, revoked, or expired
 * at its end), under the same ID.
 */
import type { AssistantMaker } from './assistant-maker.ts';
import { extendable, type Person } from '@embassys/core';
import type { Permission, PermissionTerms, Id } from '@embassys/storage';
import { envoyTemplate } from './catalog.ts';
import type { ClientContract, ClientNames } from './client-contract.ts';
import { searchWords } from './search-words.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** What a request lasts when the holder asked no end, as `approve` gives it. */
const DEFAULT_DAYS = 30;

export type RequestStatus = 'pending' | 'denied' | 'withdrawn' | 'expired';
export type GrantStatus = 'active' | 'suspended' | 'revoked' | 'expired';

/** Whether the row is still a request: it was never approved. */
export function isRequest(permission: Permission): boolean {
  return permission.status !== 'approved' && permission.status !== 'revoked';
}

/** A request's status: `expired` once it lapsed unanswered. */
export function requestStatus(permission: Permission, now: Date): RequestStatus {
  if (permission.status === 'pending' && permission.requestExpiresAt <= now) return 'expired';
  return permission.status as RequestStatus;
}

/** A grant's status: `expired` past its end, or once its one use is spent. */
export function grantStatus(permission: Permission, now: Date): GrantStatus {
  if (permission.status === 'revoked') return 'revoked';
  if (permission.validUntil && permission.validUntil <= now) return 'expired';
  if (permission.once && permission.uses > 0) return 'expired';
  return 'active';
}

/** The client API's `UserBrief`. */
export function userBrief(person: Person | null, id: string) {
  const handle = person?.username ?? '';
  return {
    id,
    handle,
    display_name: person?.name || handle || person?.email || '',
    avatar_url: null,
  };
}

/** The terms in the client API's words: an exact request's inputs, or a scoped one's range or recipients. */
function terms(permission: Permission, contract: ClientContract) {
  const { inputs, scope } = permission.terms;
  let envoyScope: Record<string, unknown> | null = null;
  if (scope) {
    const { titles, ...rest } = scope;
    envoyScope = titles === undefined ? rest : { ...rest, show_titles: titles };
  }
  return { params: contract.params(permission.capability, inputs ?? {}), scope: envoyScope };
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export interface RequestContext {
  names: ClientNames;
  /** The client API's names for the permission's inputs (`params`). */
  contract: ClientContract;
  owner: Person | null;
  holder: Person | null;
  /** The asking assistant's name, when an assistant asked. */
  agentName: string | null;
  /** Who makes the asking assistant, when an assistant asked (D142). */
  agentMaker: AssistantMaker | null;
  now: Date;
  /** For a request for longer, the permission it extends (`RequestExtends`). */
  extends?: RequestExtends | null;
  /** For the owner of a waiting write: the first write it holds, as it would run. */
  firstWrite?: Record<string, unknown> | null;
  /** For the owner of a waiting read: the accounts whose search window it names a time outside (D249). */
  outsideWindow?: Record<string, unknown>[] | null;
  /** For a read naming its own days: those days and what they limit (D249). */
  askedDates?: { from: string | null; to: string | null; field: string } | null;
}

/**
 * The client API's `RequestExtends`. Both parties see which permission and when it
 * ends; the owner also sees its parts, accounts and whether they check each
 * result, so the request page can start as the permission has them.
 */
export interface RequestExtends {
  grant_id: string;
  valid_until: string | null;
  returned_fields: string[] | null;
  connection_ids: string[] | null;
  review: boolean | null;
}

/** Why an own agent's read asks first (D267), as the apps show it: the judge's scores stay on the server (D268). */
function askedBecause(why: PermissionTerms['asked_because']) {
  if (!why) return null;
  const { scores: _scores, ...shown } = why;
  return shown;
}

/** The client API's `RequestOut`. */
export function requestOut(permission: Permission, context: RequestContext) {
  const { names, now } = context;
  const { params, scope } = terms(permission, context.contract);
  const asked = permission.askedUntil;
  const bits = Object.keys(params)
    .sort()
    .map(
      (key) =>
        `${key}=${typeof params[key] === 'string' ? params[key] : JSON.stringify(params[key])}`,
    )
    .join(', ');
  return {
    id: permission.id,
    status: requestStatus(permission, now),
    purpose: permission.purpose,
    params,
    template_ref: names.templateRef,
    template_name: names.templateName,
    connector_slug: names.connectorSlug,
    connector_display_name: names.connectorDisplayName,
    requested_validity_days: asked
      ? Math.max(1, Math.ceil((asked.getTime() - permission.createdAt.getTime()) / DAY_MS))
      : DEFAULT_DAYS,
    requested_data_window: null,
    requester: userBrief(context.holder, permission.holderId),
    owner: userBrief(context.owner, permission.ownerId),
    expires_at: permission.requestExpiresAt.toISOString(),
    decided_at: iso(permission.decidedAt),
    // The owner's words on approving or denying; both people see them.
    decision_note: permission.decisionNote,
    grant_id: null,
    created_at: permission.createdAt.toISOString(),
    summary: names.templateName + (bits ? ` (${bits})` : ''),
    agent_name: permission.requestedBy ? context.agentName : null,
    agent_client_id: permission.requestedBy,
    // Embassy's own (D142): who makes the assistant, so which company sees what it gets.
    agent_maker: permission.requestedBy ? context.agentMaker : null,
    scope,
    requested_expires_at: iso(asked),
    // An own agent's read asked first covers that call alone (D267): no end to choose.
    owner_chooses_expiry: permission.terms.each_time !== true,
    search: emailSearchWords(names, params),
    extends: context.extends ?? null,
    // Embassy's own, beside Envoy's fields (D129): a waiting request's owner
    // has no account yet and was emailed it.
    ...(context.owner?.invited && requestStatus(permission, now) === 'pending'
      ? { owner_status: 'invited' as const }
      : {}),
    // Embassy's own: what a waiting write would send or add first, for its
    // owner to read before approving (`params` holds only what it may do).
    ...(context.firstWrite ? { first_write: context.firstWrite } : {}),
    // Embassy's own (D249): for its owner, the accounts whose search window
    // it names dates outside, which approving lets it read.
    ...(context.outsideWindow ? { outside_search_window: context.outsideWindow } : {}),
    // Embassy's own (D249): the days a read names itself, for both people.
    ...(context.askedDates ? { asked_dates: context.askedDates } : {}),
    // Embassy's own (D267): one of the person's own agent's reads, asked of them
    // before anything is read, and why: the tool set to Ask each time or Auto,
    // the account, and why Auto asked, as a held review's `asked_because`.
    ...(permission.terms.each_time === true
      ? { each_time: true, asked_because: askedBecause(permission.terms.asked_because) }
      : {}),
  };
}

/** One of the owner's accounts a grant covers, the client API's `CoveredAccount`. */
export interface CoveredAccount {
  connection_id: string;
  label: string;
  status: string;
  connector_slug: string | null;
  connector_display_name: string | null;
  kind: string;
}

/** The client API's account statuses for Embassy's. */
export function accountStatus(status: string): string {
  return status === 'active'
    ? 'connected'
    : status === 'reconnect_required'
      ? 'needs_reauth'
      : status;
}

export interface GrantContext extends RequestContext {
  /** Who is looking: the owner sees the accounts and can change, the holder can extend. */
  viewerId: Id<'user'>;
  /** The accounts it covers that still exist, for the owner. */
  accounts: CoveredAccount[];
  /**
   * The accounts it covers, for either side, only to say whether it is
   * paused (`paused_reason`), as Envoy: the holder learns that, not which
   * accounts they are.
   */
  covered?: CoveredAccount[];
  /** For the owner: whether each result of it could be checked first on its accounts. */
  checkable?: boolean;
  /** Whether it covers a write, which the owner confirms one by one. */
  write: boolean;
  /** Successful and refused uses in the last seven days. */
  usage: { uses: number; refused: number };
  /** For the holder: their waiting request for longer. */
  extension: string | null;
  /** For the holder: each of their assistants on it. */
  assistants: AssistantOnPermission[] | null;
  /** The viewer's private name for the other person, on the access list. */
  nickname?: string | null;
  /** The checks each use waits for, the client API's `review_requirements`. */
  reviewRequirements: Record<string, boolean>;
  /** The holder's assistant that asked for it, by its credential id; null when none or gone. */
  requestedByCredential: string | null;
  /** On the access list: whether the assistant asking could use it now (`usable_by_this_agent`). */
  usable?: boolean;
  /** On the holder's access list: their setting for the assistant asking (`this_assistant`). */
  thisAssistant?: 'allowed' | 'ask' | 'blocked';
}

/** The client API's `AssistantOnPermission`: one of the holder's assistants on a permission they hold. */
export interface AssistantOnPermission {
  credential_id: string;
  name: string;
  client_id: string | null;
  state: 'allowed' | 'ask' | 'blocked';
  connection_ids: string[] | null;
  last_used_at: string | null;
}

/** Why a live grant cannot be used now, the client API's `paused_reason`. */
function pausedReason(status: GrantStatus, accounts: CoveredAccount[]): string | null {
  if (status !== 'active') return null;
  if (accounts.length === 0) return 'disconnected';
  if (accounts.some((a) => a.status === 'connected')) return null;
  return accounts.some((a) => a.status === 'needs_reauth') ? 'reauth_required' : 'disconnected';
}

/**
 * The parts a permission shares, the client API's `returned_fields`: those the owner
 * kept on approving (`terms.returned_fields`), else every field of its template.
 */
export function sharedFields(names: ClientNames, terms?: PermissionTerms): string[] {
  const all = envoyTemplate(names.templateRef)?.returned_fields ?? [];
  const kept = terms?.returned_fields;
  return kept ? all.filter((f) => kept.includes(f)) : [...all];
}

/**
 * The parts an approval keeps: the owner's choice within the template's
 * fields, in the template's order. Null when it keeps every part;
 * a refusal reason when it keeps none, or leaves out part of a write's receipt.
 */
export function approvedFields(
  names: ClientNames,
  effect: 'read' | 'write',
  chosen: string[] | null | undefined,
): { fields: string[] | null } | { refused: 'no_fields_left' | 'action_receipt_fields_required' } {
  const all = envoyTemplate(names.templateRef)?.returned_fields ?? [];
  // A capability with no contract in the catalog has no parts to choose.
  if (chosen == null || all.length === 0) return { fields: null };
  const kept = all.filter((f) => chosen.includes(f));
  if (effect === 'write')
    return kept.length === all.length
      ? { fields: null }
      : { refused: 'action_receipt_fields_required' };
  if (!kept.some((f) => f !== 'id')) return { refused: 'no_fields_left' };
  return { fields: kept.length === all.length ? null : kept };
}

/** An email search's words (`SearchWords`); null for anything else. */
function emailSearchWords(names: ClientNames, params: Record<string, unknown>) {
  return names.templateRef.split('@')[0] === 'email.query' ? searchWords(params.query) : null;
}

/** The fields `GrantOut` and the access list share. */
function grantFields(permission: Permission, context: GrantContext) {
  const { names, now, viewerId } = context;
  const status = grantStatus(permission, now);
  const owner = permission.ownerId === viewerId;
  const accounts = owner ? context.accounts : [];
  const { params, scope } = terms(permission, context.contract);
  return {
    status,
    purpose: permission.purpose,
    params,
    returned_fields: sharedFields(names, permission.terms),
    data_window: null,
    valid_from: (permission.decidedAt ?? permission.createdAt).toISOString(),
    valid_until: iso(permission.validUntil),
    accounts,
    connection_id: accounts.length === 1 ? accounts[0]!.connection_id : null,
    connection_ids: accounts.map((a) => a.connection_id),
    revoked_at: permission.status === 'revoked' ? iso(permission.endedAt) : null,
    revoke_reason: permission.status === 'revoked' ? permission.revokeReason : null,
    last_used_at: iso(permission.lastUsedAt),
    uses_7d: context.usage.uses,
    refused_7d: context.usage.refused,
    paused_reason: context.covered ? pausedReason(status, context.covered) : null,
    remaining_records_today: null,
    attachment_downloads: permission.terms.attachment_downloads === true,
    once: permission.once,
    scope,
    search: emailSearchWords(names, params),
    template_name: names.templateName,
    // The owner can end any live permission sooner, and have each result of
    // a read checked first where its accounts allow it; every write is
    // confirmed already.
    ...(owner
      ? {
          can_change: status === 'active',
          review_available: context.checkable === true && permission.terms.before_release !== true,
        }
      : {
          can_extend: extendable(permission, { effect: context.write ? 'write' : 'read' }, now),
          extension_request_id: context.extension,
        }),
  };
}

/** The client API's `GrantOut`. */
export function grantOut(
  permission: Permission,
  context: GrantContext,
  execution: Record<string, unknown> | null = null,
) {
  const { names } = context;
  return {
    id: permission.id,
    // Every field of the schema, with its default where Embassy has no value.
    can_change: false,
    review_available: false,
    can_extend: false,
    extension_request_id: null,
    ...grantFields(permission, context),
    template_ref: names.templateRef,
    connector_slug: names.connectorSlug,
    connector_display_name: names.connectorDisplayName,
    narrowable_params: [] as string[],
    rate_limit: {},
    owner: userBrief(context.owner, permission.ownerId),
    requester: userBrief(context.holder, permission.holderId),
    requested_by_credential_id: context.requestedByCredential,
    // No one ended it when the server did, as when its last account was removed.
    revoked_by:
      permission.status !== 'revoked'
        ? null
        : !permission.endedBy
          ? 'system'
          : permission.endedBy === permission.ownerId
            ? 'owner'
            : 'requester',
    created_at: permission.createdAt.toISOString(),
    assistants: permission.holderId === context.viewerId ? context.assistants : null,
    execution,
  };
}

/** A person on the access list, with the target the MCP tools take. */
function party(person: Person | null, id: string) {
  const { avatar_url: _, ...brief } = userBrief(person, id);
  return { ...brief, target: `user:${id}` };
}

/** One item of `GET /v1/access`'s `grants`. */
export function accessItem(permission: Permission, context: GrantContext) {
  const { names } = context;
  return {
    grant_id: permission.id,
    ...grantFields(permission, context),
    template: names.templateRef,
    connector: names.connectorSlug,
    owner: party(context.owner, permission.ownerId),
    requester: party(context.holder, permission.holderId),
    nickname: context.nickname ?? null,
    usable_by_this_agent: context.usable ?? false,
    ...(context.thisAssistant ? { this_assistant: context.thisAssistant } : {}),
    review_requirements: context.reviewRequirements,
    ...(permission.holderId === context.viewerId ? { assistants: context.assistants } : {}),
  };
}
