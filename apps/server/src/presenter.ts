/**
 * Requests, grants and the access list in the client API's shapes, for one
 * viewer (D95): the client API's names, the owner's accounts, the people on each side, the
 * assistants and the last week's use, each looked up once per answer. Make
 * one per request; it holds what it looked up only for that answer.
 */
import type { Person } from '@embassys/core';
import { extendsOf, requestInput, statusOf } from '@embassys/core';
import { outsideWindow, windowDays } from '@embassys/connector-sdk';
import type { AccessLogRecord, Id, Permission, ScopedStorage } from '@embassys/storage';
import {
  productStatus,
  productViews,
  searchWindowOut,
  type ProductView,
} from './connections-api.ts';
import { assistantMaker } from './assistant-maker.ts';
import { termsInput } from './client-contract.ts';
import { assistantsOf } from './credentials.ts';
import {
  accessItem,
  grantOut,
  requestOut,
  sharedFields,
  type AssistantOnPermission,
  type CoveredAccount,
  type GrantContext,
  type RequestExtends,
} from './permission-api.ts';
import type { Services } from './services.ts';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type Assistants = ReturnType<typeof assistantsOf>;

export class Presenter {
  /** When this answer is made: every status in it is as of now. */
  readonly now = new Date();
  private readonly s: Services;
  private readonly viewerId: Id<'user'>;
  /** The assistant asking, when an assistant lists access (`list_grants`); null in the apps. */
  private readonly clientId: string | null;
  private readonly people = new Map<Id<'user'>, Promise<Person | null>>();
  private readonly logs = new Map<'owner' | 'holder', Promise<AccessLogRecord[]>>();
  private readonly names: (clientId: string) => Promise<string>;
  private readonly holdersAssistants = new Map<Id<'user'>, Assistants>();
  private owned: Promise<ProductView[]> | null = null;
  private readonly others = new Map<Id<'user'>, Promise<ProductView[]>>();
  private extensions: Promise<Map<string, string>> | null = null;
  private aliases: Promise<Map<string, string>> | null = null;
  private mine: Assistants | null = null;
  /** The storage as the viewer sees it: only their own rows (D116). */
  private readonly scoped: ScopedStorage;

  constructor(s: Services, viewerId: Id<'user'>, clientId: string | null = null) {
    this.s = s;
    this.viewerId = viewerId;
    this.scoped = s.storage.as(viewerId);
    this.clientId = clientId;
    this.names = s.assistantNames();
  }

  /** The client API's `RequestOut`. */
  async request(p: Permission) {
    return requestOut(p, {
      ...(await this.base(p)),
      extends: await this.extending(p),
      firstWrite: await this.firstWrite(p),
      outsideWindow: await this.outsideWindow(p),
      askedDates: this.askedDates(p),
    });
  }

  /**
   * The days a read names itself (D249), each end included, and what they
   * limit, so the apps can show them where its own inputs do not, as for
   * documents and tasks. Null when it names none.
   */
  private askedDates(p: Permission) {
    const capability = this.s.registry.capabilities().get(p.capability);
    if (capability?.effect !== 'read' || !capability.window) return null;
    const bounds = capability.window.bounds(requestInput(capability, p.terms));
    if (!bounds) return null;
    const day = (at: Date) => at.toISOString().slice(0, 10);
    return {
      from: bounds.from ? day(bounds.from) : null,
      // The bounds' end is the instant after the last day.
      to: bounds.to ? day(new Date(bounds.to.getTime() - 1)) : null,
      field: capability.window.field,
    };
  }

  /**
   * For the owner of a waiting read: their accounts whose search window the
   * time it names reaches outside (D249), each with its window, which
   * approving lets it read. Null when it names none outside any.
   */
  private async outsideWindow(p: Permission) {
    if (p.ownerId !== this.viewerId || statusOf(p, this.now) !== 'pending') return null;
    const capability = this.s.registry.capabilities().get(p.capability);
    if (capability?.effect !== 'read' || !capability.window) return null;
    const bounds = capability.window.bounds(requestInput(capability, p.terms));
    if (!bounds) return null;
    const outside = (await this.ownedViews()).filter(
      (v) =>
        v.product.kind === capability.kind &&
        v.product.status === 'connected' &&
        v.product.searchWindow &&
        outsideWindow(bounds, windowDays(v.product.searchWindow, this.now)),
    );
    return outside.length
      ? outside.map((v) => ({
          connection_id: v.id,
          label: v.connection.label,
          ...searchWindowOut(v, this.now)!,
        }))
      : null;
  }

  /**
   * The first write a waiting request holds, for its owner alone: the message
   * or event approving sends or adds, which they read before they approve.
   */
  private async firstWrite(p: Permission): Promise<Record<string, unknown> | null> {
    if (p.ownerId !== this.viewerId || p.status !== 'pending') return null;
    if (this.s.registry.capabilities().get(p.capability)?.effect !== 'write') return null;
    const held = await this.s.permissions.writes(this.viewerId, p.id);
    return held.find((w) => w.status === 'pending_review' && w.input)?.input ?? null;
  }

  /** The client API's `GrantOut`, with the write the approval ran, if any. */
  async grant(p: Permission, execution: Record<string, unknown> | null = null) {
    return grantOut(p, await this.grantContext(p), execution);
  }

  /** One of the access list's grants, as the owner or the requester sees it. */
  async access(p: Permission, role: 'owner' | 'requester') {
    const { permissions } = this.s;
    this.aliases ??= this.scoped.nicknames
      .list()
      .then((list) => new Map(list.map((n) => [n.targetId, n.nickname])));
    const other = p.ownerId === this.viewerId ? p.holderId : p.ownerId;
    const nickname = (await this.aliases).get(other) ?? null;
    // `usable_by_this_agent`, and the holder's setting for this assistant.
    const mine = await permissions.forAssistant(p, {
      userId: this.viewerId,
      clientId: this.clientId,
    });
    return accessItem(p, {
      ...(await this.grantContext(p)),
      nickname,
      usable: mine.usable,
      ...(role === 'requester' && this.clientId !== null ? { thisAssistant: mine.state } : {}),
    });
  }

  private person(id: Id<'user'>): Promise<Person | null> {
    if (!this.people.has(id)) this.people.set(id, this.s.permissions.person(id));
    return this.people.get(id)!;
  }

  private ownedViews(): Promise<ProductView[]> {
    this.owned ??= productViews(this.s, this.viewerId);
    return this.owned;
  }

  /** Another person's kinds of data on their accounts, read only to say whether a permission is paused. */
  private viewsOf(ownerId: Id<'user'>): Promise<ProductView[]> {
    if (ownerId === this.viewerId) return this.ownedViews();
    if (!this.others.has(ownerId)) this.others.set(ownerId, productViews(this.s, ownerId));
    return this.others.get(ownerId)!;
  }

  private log(side: 'owner' | 'holder'): Promise<AccessLogRecord[]> {
    const { accessLog } = this.scoped;
    if (!this.logs.has(side))
      this.logs.set(
        side,
        side === 'owner' ? accessLog.list({ limit: 1000 }) : accessLog.asked({ limit: 1000 }),
      );
    return this.logs.get(side)!;
  }

  /** For the holder: each of their assistants on it, as the client API's `AssistantOnPermission`. */
  private async assistantsOn(p: Permission): Promise<AssistantOnPermission[]> {
    const { registry, auth, permissions } = this.s;
    this.mine ??= assistantsOf(auth, this.s.storage, this.viewerId);
    const [list, used] = await Promise.all([this.mine, this.scoped.accessLog.lastUsesOn([p.id])]);
    // What each agent's settings come to on it (D187): per account on your
    // own data, per person and kind of data on someone else's.
    const limits = [
      ...(await permissions.limitsOn(
        p,
        list.map((a) => a.clientId),
      )),
    ].map(([clientId, limit]) => ({ clientId, ...limit }));
    // Chosen accounts, on one's own data, as the connections the apps show.
    let accountIds: ((ids: string[]) => string[]) | null = null;
    if (limits.some((l) => l.connectionIds)) {
      const views = await this.ownedViews();
      const kind = registry.capabilities().get(p.capability)?.kind;
      accountIds = (ids) =>
        ids.map(
          (id) => views.find((v) => v.connection.id === id && v.product.kind === kind)?.id ?? id,
        );
    }
    return Promise.all(
      list.map(async (a) => {
        const limit = limits.find((l) => l.clientId === a.clientId);
        return {
          credential_id: a.credentialId,
          name: await this.names(a.clientId),
          client_id: a.clientId,
          state: limit?.state ?? 'allowed',
          connection_ids:
            limit?.connectionIds && accountIds ? accountIds(limit.connectionIds) : null,
          last_used_at: used.get(`${p.id} ${a.clientId}`)?.toISOString() ?? null,
        };
      }),
    );
  }

  private async base(p: Permission) {
    const [owner, holder, agentName, redirects] = await Promise.all([
      this.person(p.ownerId),
      this.person(p.holderId),
      p.requestedBy ? this.names(p.requestedBy) : null,
      p.requestedBy ? this.s.auth.accounts.clientRedirects(p.requestedBy).catch(() => null) : null,
    ]);
    return {
      names: this.s.contract.namesIn(p.capability, null, termsInput(p.terms)),
      contract: this.s.contract,
      owner,
      holder,
      agentName,
      agentMaker: p.requestedBy
        ? assistantMaker(p.requestedBy, redirects, holder?.username ?? null)
        : null,
      now: this.now,
    };
  }

  private async grantContext(p: Permission): Promise<GrantContext> {
    const { registry, permissions, auth } = this.s;
    const viewerId = this.viewerId;
    const isOwner = p.ownerId === viewerId;
    let checkable = false;
    const views = await this.viewsOf(p.ownerId);
    if (isOwner)
      checkable = permissions.canCheckEach(
        p.capability,
        p.connectionIds.flatMap(
          (id) => views.find((v) => v.connection.id === id)?.connection.connector ?? [],
        ),
      );
    const kind = registry.capabilities().get(p.capability)?.kind ?? p.capability.split('.')[0]!;
    // Each account as the connection the apps show for this kind of data:
    // the owner sees them; either side sees whether it is paused.
    const covered: CoveredAccount[] = p.connectionIds.flatMap((id) => {
      const view = views.find((v) => v.connection.id === id && v.product.kind === kind);
      if (!view) return [];
      return [
        {
          connection_id: view.id,
          label: view.connection.label,
          status: productStatus(view),
          connector_slug: view.slug,
          connector_display_name: view.name,
          kind,
        },
      ];
    });
    const accounts = isOwner ? covered : [];
    const since = this.now.getTime() - WEEK_MS;
    const usage = { uses: 0, refused: 0 };
    for (const entry of await this.log(isOwner ? 'owner' : 'holder')) {
      if (entry.permissionId !== p.id || entry.at.getTime() < since) continue;
      if (entry.outcome === 'ok') usage.uses += 1;
      else usage.refused += 1;
    }
    const capability = registry.capabilities().get(p.capability);
    const write = capability?.effect === 'write';
    // The checks as approved: a write to recipients or a window is
    // confirmed one by one; an exact one only when the owner chose to.
    const reviewRequirements: Record<string, boolean> = write
      ? {
          before_mutation:
            capability.approval.rule.match !== 'exact' || p.terms.before_mutation === true,
        }
      : { before_release: p.terms.before_release === true };
    let requestedByCredential: string | null = null;
    if (p.requestedBy) {
      if (!this.holdersAssistants.has(p.holderId))
        this.holdersAssistants.set(p.holderId, assistantsOf(auth, this.s.storage, p.holderId));
      // Any registration of the agent that asked, as the agent is listed now (D239).
      requestedByCredential =
        (await this.holdersAssistants.get(p.holderId)!).find((a) =>
          a.clientIds.includes(p.requestedBy!),
        )?.credentialId ?? null;
    }
    let extension: string | null = null;
    let assistants: AssistantOnPermission[] | null = null;
    if (p.holderId === viewerId) {
      this.extensions ??= permissions.extensions(viewerId);
      [extension, assistants] = await Promise.all([
        this.extensions.then((found) => found.get(p.id) ?? null),
        this.assistantsOn(p),
      ]);
    }
    return {
      ...(await this.base(p)),
      viewerId,
      accounts,
      covered,
      checkable,
      usage,
      write,
      extension,
      assistants,
      reviewRequirements,
      requestedByCredential,
    };
  }

  /** The permission a request for longer extends, as the client API's `RequestExtends`. */
  private async extending(p: Permission): Promise<RequestExtends | null> {
    const { contract } = this.s;
    const id = extendsOf(p);
    const old = id ? await this.scoped.permissions.get(id) : null;
    if (!old || old.ownerId !== p.ownerId || old.holderId !== p.holderId) return null;
    const owner = old.ownerId === this.viewerId;
    return {
      grant_id: old.id,
      valid_until: old.validUntil?.toISOString() ?? null,
      returned_fields: owner
        ? sharedFields(contract.namesIn(old.capability, null, termsInput(old.terms)), old.terms)
        : null,
      connection_ids: owner
        ? (await this.grantContext(old)).accounts.map((a) => a.connection_id)
        : null,
      review: owner ? false : null,
    };
  }
}
