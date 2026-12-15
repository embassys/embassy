/**
 * The access list: the grants a person holds
 * (`requester`) or gave (`owner`), and the share links they saved, filtered
 * and paged, for `GET /v1/access` and the MCP tool `list_grants`.
 */
import { parseId, type Id } from '@embassys/storage';
import { AccessError, looksLikeLinkToken, type SavedLink } from '@embassys/core';
import { decodeCursor, encodeCursor } from './api.ts';
import { termsInput } from './client-contract.ts';
import { grantStatus, isRequest } from './permission-api.ts';
import { Presenter } from './presenter.ts';
import type { Services } from './services.ts';
import {
  presentedLinkOut,
  savedLinkMatches,
  savedLinkOut,
  type LinkLookups,
} from './share-links-api.ts';

export async function accessListing(
  s: Services,
  viewerId: Id<'user'>,
  clientId: string | null,
  query: {
    role: 'owner' | 'requester';
    status: string | null;
    target: string | null;
    template: string | null;
    limit: number;
    cursor: string | null;
    /**
     * False leaves out the person's own permissions, on their own data for
     * their own agents (owner and holder the same): a list of the people they
     * share with either way needs none of them. True when not given.
     */
    includeOwn?: boolean;
  },
) {
  const { shareLinks, permissions, people, contract, connections } = s;
  const links: LinkLookups = { connections, contract, person: (id) => permissions.person(id) };
  const { role, status, target, template, limit } = query;
  const includeOwn = query.includeOwn ?? true;
  // Bound to the cursor only when narrowed, so a cursor from before the filter still continues.
  const filters = {
    list: 'access',
    role,
    status,
    target,
    template,
    limit,
    ...(includeOwn ? {} : { includeOwn }),
  };
  const after = await decodeCursor(query.cursor ?? undefined, filters, 4);
  const now = new Date();
  let other: Id<'user'> | null = null;
  let savedTarget: SavedLink | null = null;
  const saved = role === 'requester' ? await shareLinks.saved(viewerId) : [];
  if (target) {
    const named = target.trim();
    if (looksLikeLinkToken(named, shareLinks.scheme) || named.includes('/app/share#')) {
      const link = await shareLinks.byToken(shareLinks.tokenOf(named));
      if (!link) throw new AccessError('share_link_not_found', 'no share link matches this');
      const presented = await presentedLinkOut(links, link, now);
      return {
        role,
        grants: [],
        saved_links: [],
        presented_link: !template || template === presented.template ? presented : null,
        next_cursor: null,
      };
    }
    if (named.startsWith('link:')) {
      savedTarget = saved.find((s) => `link:${s.saved.id}` === named) ?? null;
      if (!savedTarget) throw new AccessError('target_not_found', target);
    } else {
      const userId = named.startsWith('user:')
        ? parseId('user', named.slice('user:'.length))
        : null;
      const found = named.startsWith('user:')
        ? userId && (await permissions.person(userId))
        : await people.find(named, viewerId);
      const nicknamed = named.includes('@')
        ? []
        : saved.filter((s) => s.saved.nickname?.toLowerCase() === named.toLowerCase());
      if (found && nicknamed.length === 0) other = found.id;
      else if (!found && nicknamed.length === 1) savedTarget = nicknamed[0]!;
      else if (found || nicknamed.length > 1)
        throw new AccessError('target_ambiguous', 'ask the user which one they mean');
      else throw new AccessError('target_not_found', target);
    }
  }
  const shape = new Presenter(s, viewerId, clientId);
  const { given, received } = await permissions.list(viewerId);
  const matching = savedTarget
    ? []
    : (role === 'owner' ? given : received)
        .map((view) => view.permission)
        .filter(
          (p) =>
            !isRequest(p) &&
            (includeOwn || p.ownerId !== p.holderId) &&
            (!status || grantStatus(p, shape.now) === status) &&
            (!other || (role === 'owner' ? p.holderId : p.ownerId) === other) &&
            (!template ||
              contract.namesIn(p.capability, null, termsInput(p.terms)).templateRef === template),
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
  const savedLinks = (savedTarget ? [savedTarget] : saved).filter(
    (s) =>
      (!other || s.link.ownerId === other) &&
      savedLinkMatches(s, status, now) &&
      (!template ||
        contract.namesIn(s.link.capability, null, s.link.input).templateRef === template),
  );
  // Where each list continues: after a row, or done.
  const position = (at: unknown, id: unknown) => {
    if (id === 'done' && at === null) return 'done' as const;
    if (at instanceof Date && typeof id === 'string') return { at: at.getTime(), id };
    throw new AccessError('cursor_invalid', 'this cursor is malformed; start the list again');
  };
  const grantsFrom = after ? position(after[0], after[1]) : null;
  const linksFrom = after ? position(after[2], after[3]) : null;
  const rest = <T>(rows: T[], from: typeof grantsFrom, key: (row: T) => [Date, string]) =>
    from === 'done'
      ? []
      : from
        ? rows.filter((row) => {
            const [at, id] = key(row);
            return at.getTime() < from.at || (at.getTime() === from.at && id < from.id);
          })
        : rows;
  const grantsLeft = rest(matching, grantsFrom, (p) => [p.createdAt, p.id]);
  const linksLeft = rest(savedLinks, linksFrom, (s) => [s.saved.createdAt, s.saved.id]);
  const grantsPage = grantsLeft.slice(0, limit);
  const linksPage = linksLeft.slice(0, limit);
  const lastGrant = grantsPage.at(-1);
  const lastLink = linksPage.at(-1);
  const moreGrants = grantsLeft.length > limit;
  const moreLinks = linksLeft.length > limit;
  return {
    role,
    grants: await Promise.all(grantsPage.map((p) => shape.access(p, role))),
    saved_links: await Promise.all(linksPage.map((s) => savedLinkOut(links, s, now))),
    next_cursor:
      moreGrants || moreLinks
        ? await encodeCursor(
            [
              moreGrants && lastGrant ? lastGrant.createdAt : null,
              moreGrants && lastGrant ? lastGrant.id : 'done',
              moreLinks && lastLink ? lastLink.saved.createdAt : null,
              moreLinks && lastLink ? lastLink.saved.id : 'done',
            ],
            filters,
          )
        : null,
  };
}
