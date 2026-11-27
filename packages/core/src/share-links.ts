/**
 * Share links: the owner
 * makes one fixed read of one of their accounts readable by whoever holds a
 * token, until it ends or its uses run out. A link always ends, reads only,
 * and its reader may change nothing about what it reads. Someone signed in can
 * keep a link in their list (a saved link) and have their assistant read
 * through it by naming it as the target.
 *
 * Only the token's SHA-256 is kept; the token is shown once, when the link is
 * made. A first page spends one use; a further page of the same read, with
 * its cursor, spends none but is refused once the link ended or was revoked.
 */
import type { Capability } from '@embassys/connector-sdk';
import {
  parseId,
  type Id,
  type SavedShareLink,
  type ShareLink,
  type ShareLinkStore,
} from '@embassys/storage';
import type { Access, RunResult } from './access.ts';
import { canonical, digest } from './canonical.ts';
import type { Connections } from './connections.ts';
import { mint } from './grant.ts';
import { AccessError } from './errors.ts';
import { checkBindings } from './permissions/policy/terms.ts';
import type { Person } from './permissions/types.ts';

/**
 * The link token scheme: `envoy_link_` and 32 random bytes, base64url. The
 * Embassys apps and assistants know links by it (docs/compatibility.md), so it
 * is always accepted, and new links use it unless the server names another
 * (`tokenPrefix`, D112).
 */
export const LINK_TOKEN_SCHEME = 'envoy_link';
const TOKEN_BYTES = 32;
/** How much of the token, after its scheme, the owner's list shows. */
const PREFIX_LENGTH = 12;
/** The longest a link may last, in hours: a week. */
export const LINK_MAX_HOURS = 168;
/** The most live links one owner may have at once. */
export const LINK_MAX_ACTIVE = 50;
/**
 * The most uses a link may allow (D148): a forwarded or leaked link gives
 * its access to whoever holds it, so a link is for a few people, not a crowd.
 */
export const LINK_MAX_USES = 100;
/** The uses a link allows when its owner gives none: one (D148). */
export const LINK_DEFAULT_USES = 1;
/** The page size of a link's read. */
const PAGE_SIZE = 25;

/** Why a link cannot be used, in the client API's reasons. */
export type LinkRefusal =
  | 'grant_revoked'
  | 'grant_expired'
  | 'grant_not_yet_valid'
  | 'link_exhausted';

/** What each refusal says, for whoever holds the link. */
const REFUSED: Record<LinkRefusal, string> = {
  grant_revoked: 'its owner revoked this share link',
  grant_expired: 'this share link has ended',
  grant_not_yet_valid: 'this share link cannot be used yet',
  link_exhausted: 'this share link was used as many times as its owner allowed',
};

/** A link's state for its holder. */
export type SavedLinkState = 'active' | 'expired' | 'exhausted' | 'not_yet_valid' | 'revoked';

export interface NewLink {
  capability: string;
  /** The owner's account it reads. */
  connectionId: Id<'connection'>;
  /** The capability's inputs every read runs with, without paging. */
  input: Record<string, unknown>;
  /** How long it lasts, in whole hours. */
  expiresInHours: number;
  /** Null for no limit on uses (never on time). */
  maxUses: number | null;
  /** The parts it shares, by the client API's `returned_fields` names; null for all. */
  returnedFields: string[] | null;
  /** The owner's choices, such as which calendar; left out for a capability without any. */
  bindings?: Record<string, unknown> | null | undefined;
  label: string | null;
}

/** A saved link with the link it saves. */
export interface SavedLink {
  saved: SavedShareLink;
  link: ShareLink;
}

export interface ShareLinksOptions {
  store: ShareLinkStore;
  access: Access;
  connections: Connections;
  people: { get(id: string): Promise<Person | null> };
  /** The server's address: a share link names its share page. */
  publicUrl: string;
  /**
   * What new tokens start with, before `_`; `LINK_TOKEN_SCHEME` when left
   * out. Tokens with either are accepted (D112).
   */
  tokenPrefix?: string;
  /**
   * Told of each use spent, after it is spent: the link with its new count,
   * and who read it when they were signed in (a saved link), so its owner is
   * shown each use as it happens (D148).
   */
  used?: (link: ShareLink, readerId: Id<'user'> | null) => void;
  now?: () => Date;
}

/** SHA-256 of a token, hex: how a link is found. */
export function hashLinkToken(token: string): Promise<string> {
  return digest(token);
}

/**
 * Whether a string is shaped like a link's token, before looking it up: the
 * `envoy_link_` scheme, or the server's own prefix (D112).
 */
export function looksLikeLinkToken(candidate: string, prefix: string = LINK_TOKEN_SCHEME): boolean {
  return (
    (candidate.startsWith(`${LINK_TOKEN_SCHEME}_`) || candidate.startsWith(`${prefix}_`)) &&
    candidate.length <= 256
  );
}

function newToken(scheme: string): { token: string; prefix: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return { token: `${scheme}_${secret}`, prefix: secret.slice(0, PREFIX_LENGTH) };
}

/** Why a link cannot be used now, or null. */
export function linkRefusal(
  link: ShareLink,
  now: Date,
  options: { budget?: boolean } = {},
): LinkRefusal | null {
  if (link.status === 'revoked') return 'grant_revoked';
  if (link.expiresAt <= now) return 'grant_expired';
  if (link.validFrom > now) return 'grant_not_yet_valid';
  if (options.budget !== false && link.maxUses !== null && link.uses >= link.maxUses)
    return 'link_exhausted';
  return null;
}

/** A saved link's state; expiry before exhaustion. */
export function savedLinkState(link: ShareLink, now: Date): SavedLinkState {
  if (link.status === 'revoked') return 'revoked';
  if (link.expiresAt <= now) return 'expired';
  if (link.maxUses !== null && link.uses >= link.maxUses) return 'exhausted';
  if (link.validFrom > now) return 'not_yet_valid';
  return 'active';
}

/** The fields of a capability's input that page a read, and are never part of a link. */
function pagingFields(capability: Capability<unknown>): string[] {
  const list = capability.list;
  return [list?.cursor?.input, list?.pageSize].filter((f): f is string => typeof f === 'string');
}

export class ShareLinks {
  private readonly options: ShareLinksOptions;

  constructor(options: ShareLinksOptions) {
    this.options = options;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  /** What new tokens start with (D112). */
  get scheme(): string {
    return this.options.tokenPrefix ?? LINK_TOKEN_SCHEME;
  }

  /**
   * Whether a capability can be read through a link: a read its contract lets
   * a link share (`Capability.shareable`; never where the owner is). An
   * account a phone answers for is refused when the link is made, since
   * nobody is there to answer for a stranger.
   */
  shareable(capabilityId: string): boolean {
    const capability = this.options.access.capability(capabilityId);
    return capability.effect === 'read' && capability.shareable !== false;
  }

  /**
   * Inputs as a link keeps and compares them: as the capability reads them
   * (a search in its one spelling), without paging, in one canonical form.
   */
  private linkInput(capability: Capability<unknown>, input: Record<string, unknown>) {
    const paging = pagingFields(capability);
    const parsed = capability.input.safeParse(input);
    if (!parsed.success)
      throw new AccessError('invalid_input', parsed.error.issues.map((i) => i.message).join('; '));
    const read = Object.fromEntries(
      Object.entries(parsed.data as Record<string, unknown>).filter(
        ([k, v]) => v !== undefined && !paging.includes(k),
      ),
    );
    return JSON.parse(canonical(read)) as Record<string, unknown>;
  }

  /**
   * Makes a link. Returns it and its token, which is never shown again.
   * Refuses rather than narrows: the owner is the only one deciding.
   */
  async create(ownerId: Id<'user'>, link: NewLink): Promise<{ link: ShareLink; token: string }> {
    const { access, connections, store } = this.options;
    const now = this.now();
    if (!this.shareable(link.capability))
      throw new AccessError(
        'template_not_shareable',
        'share links read only, and never a location',
      );
    const capability = access.capability(link.capability);
    if (!Number.isInteger(link.expiresInHours) || link.expiresInHours < 1)
      throw new AccessError(
        'expiry_required',
        'a share link must expire; give it a duration in hours',
      );
    if (link.expiresInHours > LINK_MAX_HOURS)
      throw new AccessError(
        'expiry_too_long',
        `a share link may last at most ${LINK_MAX_HOURS} hours`,
      );
    if (
      link.maxUses !== null &&
      (!Number.isInteger(link.maxUses) || link.maxUses < 1 || link.maxUses > LINK_MAX_USES)
    )
      throw new AccessError(
        'max_uses_invalid',
        `give a whole number of uses, from 1 to ${LINK_MAX_USES}`,
      );
    // Never unlimited: a link given no number of uses allows one (D148).
    const maxUses = link.maxUses ?? LINK_DEFAULT_USES;
    const serving = await connections.serving(ownerId, link.capability, { includeInactive: true });
    const account = serving.find((c) => c.id === link.connectionId);
    if (!account)
      throw new AccessError('connector_not_found', 'no such account, or it cannot serve this');
    if (account.status !== 'active')
      throw new AccessError('connector_reauth_required', 'reconnect this account first');
    if (!access.answersAtOnce(account.connector))
      throw new AccessError(
        'template_not_shareable',
        'an account a phone answers for cannot be shared by link',
      );
    const input = this.linkInput(capability, link.input);
    this.checkRange(capability, input);
    const bindings = capability.bindings?.length
      ? checkBindings(capability, link.bindings ?? {})
      : null;
    const live = (await store.list(ownerId)).filter(
      (l) => linkRefusal(l, now, { budget: false }) === null,
    );
    if (live.length >= LINK_MAX_ACTIVE)
      throw new AccessError(
        'too_many_active_links',
        `you have ${live.length} live share links; revoke one before creating another (limit ${LINK_MAX_ACTIVE})`,
      );
    const { token, prefix } = newToken(this.scheme);
    const made = await store.create(
      {
        ownerId,
        capability: capability.id,
        connectionId: account.id,
        input,
        terms: {
          ...(link.returnedFields ? { returned_fields: [...link.returnedFields] } : {}),
          ...(bindings ? { bindings } : {}),
        },
        tokenHash: await hashLinkToken(token),
        tokenPrefix: prefix,
        label: link.label,
        validFrom: now,
        expiresAt: new Date(now.getTime() + link.expiresInHours * 3_600_000),
        maxUses,
      },
      now,
    );
    return { link: made, token };
  }

  /**
   * A time range must be closed and fit one read: a link reads exactly its
   * range on every use, and is refused rather than read in part.
   */
  private checkRange(capability: Capability<unknown>, input: Record<string, unknown>) {
    const rule = capability.approval.rule;
    if (rule.match !== 'window') return;
    const instant = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);
    const from = instant(input[rule.from]);
    const to = instant(input[rule.to]);
    if (Number.isNaN(from) || Number.isNaN(to) || !(from < to))
      throw new AccessError(
        'window_required',
        'a share link reads a range with a start and an end',
      );
    if (to - from > rule.maxDays * 86_400_000)
      throw new AccessError('window_too_long', `a share link reads at most ${rule.maxDays} days`);
  }

  /** The owner's links, newest first. */
  list(ownerId: Id<'user'>): Promise<ShareLink[]> {
    return this.options.store.list(ownerId);
  }

  /** One of the owner's links; not theirs and no such link are the same refusal. */
  async get(ownerId: Id<'user'>, id: Id<'shareLink'>): Promise<ShareLink> {
    const link = await this.options.store.get(id);
    if (!link || link.ownerId !== ownerId) throw new AccessError('share_link_not_found');
    return link;
  }

  /** Revokes one of the owner's links; revoking one already revoked answers it as it is. */
  async revoke(
    ownerId: Id<'user'>,
    id: Id<'shareLink'>,
    reason: string | null,
  ): Promise<ShareLink> {
    const link = await this.get(ownerId, id);
    if (link.status === 'revoked') return link;
    return (
      (await this.options.store.revoke(id, ownerId, this.now(), reason)) ?? this.get(ownerId, id)
    );
  }

  /** The link a token opens, or null. */
  async byToken(token: string): Promise<ShareLink | null> {
    if (!looksLikeLinkToken(token, this.scheme)) return null;
    return this.options.store.byToken(await hashLinkToken(token));
  }

  /**
   * Reads through a link for whoever holds its token (redeeming it): its
   * own inputs, a page at a time. `params`, when given, must be its own.
   */
  async redeem(
    token: string,
    options: {
      cursor?: string | null | undefined;
      pageSize?: number | null | undefined;
      traceId?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<{ link: ShareLink; result: RunResult }> {
    const link = await this.byToken(token);
    if (!link) throw new AccessError('link_not_found', 'this link is not valid');
    const result = await this.read(link, {
      actor: 'link',
      cursor: options.cursor ?? null,
      pageSize: options.pageSize ?? PAGE_SIZE,
      traceId: options.traceId,
      signal: options.signal,
    });
    return { link, result };
  }

  /**
   * Runs a link's read: checks it can be used, spends a use on a first page,
   * and runs its inputs on its account with its parts and choices.
   */
  private async read(
    link: ShareLink,
    run: {
      actor: string;
      requesterId?: Id<'user'> | undefined;
      cursor: string | null;
      pageSize: number;
      traceId?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<RunResult> {
    const { access, store, people } = this.options;
    const now = this.now();
    const refusal = linkRefusal(link, now, { budget: !run.cursor });
    if (refusal) throw new AccessError(refusal, REFUSED[refusal]);
    if (!(await people.get(link.ownerId))) throw new AccessError('target_not_found');
    if (!link.connectionId) throw new AccessError('not_connected', link.capability);
    const capability = access.capability(link.capability);
    if (!Number.isInteger(run.pageSize) || run.pageSize < 1 || run.pageSize > 100)
      throw new AccessError('page_size_invalid', 'page_size is from 1 to 100');
    if (!run.cursor) {
      const spent = await store.use(link.id, now);
      if (!spent) {
        const current = (await store.get(link.id)) ?? link;
        const why = linkRefusal(current, now) ?? 'link_exhausted';
        throw new AccessError(why, REFUSED[why]);
      }
      this.options.used?.(spent, run.requesterId ?? null);
    }
    const list = capability.list;
    const input = {
      ...link.input,
      ...(list?.pageSize ? { [list.pageSize]: run.pageSize } : {}),
      ...(run.cursor && list?.cursor ? { [list.cursor.input]: run.cursor } : {}),
    };
    if (run.cursor && !list?.cursor)
      throw new AccessError('pagination_not_supported', 'this read has one page');
    return access.run(mint({ kind: 'share_link', link, reader: run.requesterId ?? null }), {
      actor: run.actor,
      capability: capability.id,
      input,
      traceId: run.traceId,
      signal: run.signal,
      // Its owner set its inputs: a time they named outside the account's
      // search window is read as they set it (D249).
      outsideApproved: await access.outsideWindow(link.ownerId, capability.id, link.input, {
        connectionIds: [link.connectionId],
      }),
    });
  }

  /**
   * The token a reference names: the token itself, or this server's share
   * page with the token after `#`.
   */
  tokenOf(reference: string): string {
    const text = reference.trim();
    if (looksLikeLinkToken(text, this.scheme)) return text;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new AccessError('share_link_invalid', 'use a share link from this server');
    }
    const base = new URL(this.options.publicUrl);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.host !== base.host ||
      url.pathname !== '/app/share'
    )
      throw new AccessError('share_link_invalid', 'use a share link from this server');
    let fragment = url.hash.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      // Left as it is; it then fails the shape check.
    }
    const named = new URLSearchParams(fragment).get('token');
    const token = named ?? fragment;
    if (!looksLikeLinkToken(token, this.scheme)) throw new AccessError('share_link_invalid');
    return token;
  }

  /**
   * Keeps a link in the user's list: refused once it
   * can no longer be used, except that saving one already saved answers it.
   * Saving reads nothing and spends no use.
   */
  async save(userId: Id<'user'>, reference: string, nickname: string | null): Promise<SavedLink> {
    const { store, people } = this.options;
    const link = await this.byToken(this.tokenOf(reference));
    if (!link) throw new AccessError('share_link_not_found');
    const existing = (await store.listSaved(userId)).find((s) => s.linkId === link.id);
    const refusal = linkRefusal(link, this.now(), { budget: !existing });
    if (refusal) throw new AccessError(refusal, REFUSED[refusal]);
    if (!(await people.get(link.ownerId))) throw new AccessError('target_not_found');
    if (existing) return { saved: existing, link };
    const { saved } = await store.save(userId, link.id, nickname, this.now());
    return { saved, link };
  }

  /** The user's saved links with their links, newest first. */
  async saved(userId: Id<'user'>): Promise<SavedLink[]> {
    const { store } = this.options;
    const rows = await store.listSaved(userId);
    const found = await Promise.all(
      rows.map(async (saved) => ({ saved, link: await store.get(saved.linkId) })),
    );
    return found.filter((s): s is SavedLink => s.link !== null);
  }

  /** Renames one of the user's saved links. */
  async rename(
    userId: Id<'user'>,
    id: Id<'savedShareLink'>,
    nickname: string | null,
  ): Promise<SavedShareLink> {
    const renamed = await this.options.store.renameSaved(id, userId, nickname);
    if (!renamed) throw new AccessError('saved_link_not_found');
    return renamed;
  }

  /** Removes one of the user's saved links; removing one that is gone is fine. */
  async remove(userId: Id<'user'>, id: Id<'savedShareLink'>): Promise<void> {
    await this.options.store.removeSaved(id, userId);
  }

  /**
   * The saved links an assistant's `target` names: `link:<saved id>`, a share link (saved for the user as
   * it is used), or the user's own name for saved links in any case. Empty
   * when it names none; never a person.
   */
  async targets(userId: Id<'user'>, target: string): Promise<SavedLink[]> {
    const text = target.trim();
    if (text.startsWith('link:')) {
      const id = parseId('savedShareLink', text.slice('link:'.length));
      const saved = id ? await this.options.store.saved(id) : null;
      if (!saved || saved.userId !== userId) throw new AccessError('target_not_found', text);
      const link = await this.options.store.get(saved.linkId);
      if (!link) throw new AccessError('target_not_found', text);
      return [{ saved, link }];
    }
    if (looksLikeLinkToken(text, this.scheme) || text.includes('/app/share#'))
      return [await this.save(userId, text, null)];
    // An address or `@username` is never a nickname.
    if (text.includes('@')) return [];
    const wanted = text.toLowerCase();
    return (await this.saved(userId)).filter((s) => s.saved.nickname?.toLowerCase() === wanted);
  }

  /**
   * An assistant reads through a saved link: the
   * capability must be the link's and the inputs exactly its own, besides
   * paging. Checked again on every call, so removing the saved link or
   * revoking the link stops a read already paging.
   */
  async readSaved(
    caller: { userId: Id<'user'>; clientId: string },
    saved: SavedLink,
    capabilityId: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ owner: Person; result: RunResult }> {
    const { access, store, people } = this.options;
    const current = await store.saved(saved.saved.id);
    if (!current || current.userId !== caller.userId) throw new AccessError('saved_link_not_found');
    const link = await store.get(current.linkId);
    if (!link) throw new AccessError('saved_link_not_found');
    if (link.capability !== capabilityId) throw new AccessError('share_link_template_mismatch');
    const capability = access.capability(capabilityId);
    const list = capability.list;
    if (canonical(this.linkInput(capability, input)) !== canonical(link.input))
      throw new AccessError(
        'share_link_input_mismatch',
        'a share link reads exactly what its owner set; use its inputs',
      );
    const cursor = list?.cursor ? input[list.cursor.input] : undefined;
    const size = list?.pageSize ? input[list.pageSize] : undefined;
    const owner = await people.get(link.ownerId);
    if (!owner) throw new AccessError('target_not_found');
    const result = await this.read(link, {
      actor: caller.clientId,
      requesterId: caller.userId,
      cursor: typeof cursor === 'string' ? cursor : null,
      pageSize: typeof size === 'number' ? size : PAGE_SIZE,
      signal,
    });
    return { owner, result };
  }
}
