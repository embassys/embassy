/**
 * IDs by what they name (D115). Every row's ID has a kind, and its type
 * carries it: an `Id<'connection'>` is not an `Id<'permission'>`, and a plain
 * string is neither, so passing one where the other is meant does not
 * type-check. An ID from outside (a route's path, a tool's arguments, a
 * federated call, a form) becomes one only through `parseId`, which answers
 * null for anything that cannot name a row of that kind; the caller answers
 * that as it answers an ID that names nothing. The storage then never sees a
 * malformed ID, so it does not check them again.
 */

import * as z from 'zod';

declare const idKind: unique symbol;

/** What an ID names. */
export type IdKind =
  /** A person: Better Auth's `user` row. */
  | 'user'
  | 'connection'
  | 'permission'
  /** A read kept under a permission, or a record or attachment opened from one. */
  | 'execution'
  /** A write held for someone to confirm. */
  | 'action'
  | 'shareLink'
  | 'savedShareLink'
  | 'notification'
  | 'pushDevice'
  | 'pushDelivery'
  | 'deviceAsk'
  | 'mcpSubscription'
  | 'mcpDelivery'
  /** A question one person's agent asked another person's agents (D259). */
  | 'question'
  | 'remoteAssistant'
  /** An assistant's key pair for one sign-in (D198), of which only the public half is kept. */
  | 'agentKey'
  /** One of a person's devices that holds their root (D198). */
  | 'deviceKey'
  | 'invite'
  | 'accessLogEntry'
  /** A staged attachment upload for a write tool. */
  | 'upload';

/** An ID of one kind (or, as `Id<'a' | 'b'>`, of either). */
export type Id<K extends IdKind> = string & { readonly [idKind]: K };

/** Server-made IDs are UUIDs (v7 since D92, v4 before, v5 for MCP subscriptions). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Better Auth's user IDs: UUIDs here, but accounts made before the server
 * chose them, and tests, have other short names. Text columns hold them.
 */
const USER = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether `raw` can be an ID of this kind. */
export function isId<K extends IdKind>(kind: K, raw: unknown): raw is Id<K> {
  return typeof raw === 'string' && (kind === 'user' ? USER : UUID).test(raw);
}

/**
 * An ID of this kind from outside, or null when it cannot name one. Given
 * several kinds, an ID of any of them, for an address that names either (a
 * review is a held read or a held write).
 */
export function parseId<K extends IdKind>(kind: K | readonly K[], raw: unknown): Id<K> | null {
  const kinds: readonly K[] = typeof kind === 'string' ? [kind] : kind;
  return kinds.some((one) => isId(one, raw)) ? (raw as Id<K>) : null;
}

/**
 * An ID the code itself holds as text and knows the kind of: one the
 * storage wrote (a list in a JSON column, a notification's subject) or a
 * test's fixture. Never for an ID from outside: that is `parseId`.
 */
export function idOf<K extends IdKind>(_kind: K, known: string): Id<K> {
  return known as Id<K>;
}

/** A Zod schema for an ID of this kind, for what is parsed or opened with one. */
export function idSchema<K extends IdKind>(kind: K) {
  return z
    .string()
    .refine((raw) => isId(kind, raw), { message: `not a ${kind} ID` })
    .transform((raw) => raw as Id<K>);
}
