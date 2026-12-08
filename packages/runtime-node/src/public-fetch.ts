/**
 * Calls to addresses someone else chose, from Node (D243): custom
 * connectors' calls to their providers and the documents their developers
 * name. Each connection resolves its name once and is refused if any of the
 * name's addresses is not public; it then connects to the address checked,
 * keeping the name for TLS and `Host`, so a second lookup (DNS rebinding)
 * cannot lead it elsewhere. An address literal is refused before any lookup.
 * Redirects are the caller's (`publicOnly` in `@embassys/server` checks each one).
 *
 * The call goes through undici's own `fetch`, not Node's: an undici `Agent`
 * works only with the `fetch` of the same undici release, and the one built
 * into Node differs between Node versions.
 */
import { BlockedAddress, isPublicAddress } from '@embassys/server';
import { Agent, fetch as undiciFetch } from 'undici';
import { checkedLookup, type Resolve } from './lookup.ts';

export { checkedLookup, type Resolve };

export interface PublicFetchOptions {
  /** How names are resolved; `dns.lookup` when left out. For tests. */
  resolve?: Resolve;
  /** Which addresses may be reached; public ones when left out. For tests. */
  allowed?: (address: string) => boolean;
}

/** A `fetch` whose every connection goes only to an address `checkedLookup` allowed. */
export function publicFetchWith(options: PublicFetchOptions = {}): typeof fetch {
  const allowed = options.allowed ?? isPublicAddress;
  const dispatcher = new Agent({ connect: { lookup: checkedLookup(options.resolve, allowed) } });
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    // Sockets skip the lookup for an address literal, so it is checked here.
    if ((/^[\d.]+$/.test(host) || host.includes(':')) && !allowed(host))
      throw new BlockedAddress(url.hostname);
    const response = await undiciFetch(request.url, {
      method: request.method,
      headers: [...request.headers],
      body: request.body,
      duplex: 'half',
      redirect: request.redirect,
      signal: request.signal,
      dispatcher,
    });
    // Callers get Node's own `Response`, like any other `fetch`.
    return new Response(response.body as ReadableStream<Uint8Array> | null, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  };
}

/** Reaches only public addresses, each name checked when resolved (D243). */
export const publicFetch: typeof fetch = publicFetchWith();
