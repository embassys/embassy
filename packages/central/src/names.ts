/**
 * Tenant names and the addresses built from them.
 *
 * A tenant is named by a short name (`acme`), never a domain, so a server with
 * only a default cloud address can still have one. A name has no dots, which is
 * what keeps `ann@acme` (a person on tenant `acme`) apart from `ann@acme.com`
 * (an email address).
 */

/** 2 to 31 characters: a lowercase letter first, then letters, digits or hyphens, never ending in a hyphen. */
const NAME = /^[a-z](?:[a-z0-9-]{0,29}[a-z0-9])$/;

/** A person's handle on a tenant. */
const HANDLE = /^[a-z0-9_]{3,30}$/;

export function validName(name: unknown): name is string {
  return typeof name === 'string' && NAME.test(name);
}

/** `handle@tenant`; `tenant` is null for a bare handle (the asker's own tenant). */
export interface Address {
  readonly handle: string;
  readonly tenant: string | null;
}

export function formatAddress(address: Address): string {
  return address.tenant ? `${address.handle}@${address.tenant}` : address.handle;
}

/**
 * The person a target names, or null when it is not a person's address.
 *
 * `ann` and `@ann` are a handle on the asker's own tenant; `ann@acme` is handle
 * `ann` on tenant `acme`. Anything with a dot after the `@` is an email address,
 * and anything else that doesn't fit is not an address.
 */
export function parseAddress(value: string | null | undefined): Address | null {
  let text = (value ?? '').trim().toLowerCase();
  if (text.startsWith('@')) text = text.slice(1);
  const at = text.indexOf('@');
  const handle = at === -1 ? text : text.slice(0, at);
  if (!HANDLE.test(handle)) return null;
  if (at === -1) return { handle, tenant: null };
  const tenant = text.slice(at + 1);
  if (!validName(tenant)) return null;
  return { handle, tenant };
}
