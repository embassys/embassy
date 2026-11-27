/**
 * Share links and saved links in the client API's shapes (`ShareLinkOut`,
 * `ShareLinkCreated`, `QueryOut` and the saved links of `GET /v1/access`,
 * `contracts/openapi.json`). The behavior is `ShareLinks` in `@embassys/core`; this file only translates, and
 * the routes are in `./routes/share-links.ts`.
 */
import { type Connections, type Person, type SavedLink, savedLinkState } from '@embassys/core';
import type { ShareLink, Id } from '@embassys/storage';
import type { ClientContract } from './client-contract.ts';
import { sharedFields } from './permission-api.ts';

const iso = (date: Date | null) => (date ? date.toISOString() : null);

/** What describing a link looks up: the owner's accounts and people. */
export interface LinkLookups {
  connections: Connections;
  contract: ClientContract;
  person: (id: Id<'user'>) => Promise<Person | null>;
}

/** The client API's names for what a link reads, by the account it reads. */
export async function namesOf(options: LinkLookups, link: ShareLink) {
  const account = link.connectionId
    ? (await options.connections.list(link.ownerId)).find((a) => a.id === link.connectionId)
    : undefined;
  return options.contract.namesIn(link.capability, account?.connector, link.input);
}

/** The client API's `ShareLinkOut`: never the token, nor its hash. */
export async function shareLinkOut(options: LinkLookups, link: ShareLink, now: Date) {
  const names = await namesOf(options, link);
  return {
    id: link.id,
    // A link is `expired` as soon as it ends, with no sweeper to mark it.
    status: link.status === 'revoked' ? 'revoked' : link.expiresAt <= now ? 'expired' : 'active',
    label: link.label,
    token_prefix: link.tokenPrefix,
    template_ref: names.templateRef,
    template_name: names.templateName,
    connector_slug: names.connectorSlug,
    connector_display_name: names.connectorDisplayName,
    params: options.contract.linkParams(link.capability, link.input),
    returned_fields: sharedFields(names, link.terms),
    data_window: null,
    // No per-link quotas: business rate limits are a deployment's own (D61).
    rate_limit: {},
    valid_from: link.validFrom.toISOString(),
    expires_at: link.expiresAt.toISOString(),
    max_uses: link.maxUses,
    use_count: link.uses,
    last_used_at: iso(link.lastUsedAt),
    revoked_at: iso(link.revokedAt),
    revoke_reason: link.revokeReason,
    created_at: link.createdAt.toISOString(),
  };
}

/** The client API's `person` for a saved link's owner. */
function personOut(person: Person | null, id: string) {
  const handle = person?.username ?? '';
  return {
    id,
    target: `user:${id}`,
    handle,
    display_name: person?.name || handle || person?.email || '',
  };
}

/** One of `saved_links` in `GET /v1/access` and `list_grants`. */
export async function savedLinkOut(options: LinkLookups, saved: SavedLink, now: Date) {
  const { link } = saved;
  const names = await namesOf(options, link);
  return {
    id: saved.saved.id,
    target: `link:${saved.saved.id}`,
    kind: 'saved_link',
    nickname: saved.saved.nickname,
    owner: personOut(await options.person(link.ownerId), link.ownerId),
    status: savedLinkState(link, now),
    expires_at: link.expiresAt.toISOString(),
    remaining_uses: link.maxUses === null ? null : Math.max(0, link.maxUses - link.uses),
    template: names.templateRef,
    template_name: names.templateName,
    params: options.contract.linkParams(link.capability, link.input),
    returned_fields: sharedFields(names, link.terms),
  };
}

/** What a share link presented by its token would read, without saving or using it. */
export async function presentedLinkOut(options: LinkLookups, link: ShareLink, now: Date) {
  const names = await namesOf(options, link);
  return {
    kind: 'presented_link',
    owner: personOut(await options.person(link.ownerId), link.ownerId),
    template: names.templateRef,
    template_name: names.templateName,
    status: savedLinkState(link, now),
    params: options.contract.linkParams(link.capability, link.input),
    returned_fields: sharedFields(names, link.terms),
    expires_at: link.expiresAt.toISOString(),
    remaining_uses: link.maxUses === null ? null : Math.max(0, link.maxUses - link.uses),
    next_step:
      'Call the tool for this template with these inputs and the original share link as target. ' +
      'The owner already allowed this bounded read; no permission request is needed. ' +
      'Reading saves the link to your account and spends one use.',
  };
}

/** Whether a saved link is in the state a `status` filter of the access list asks. */
export function savedLinkMatches(saved: SavedLink, status: string | null, now: Date): boolean {
  if (!status) return true;
  const state = savedLinkState(saved.link, now);
  if (status === 'active') return state === 'active';
  if (status === 'revoked') return state === 'revoked';
  if (status === 'expired') return saved.link.expiresAt <= now;
  return false;
}
