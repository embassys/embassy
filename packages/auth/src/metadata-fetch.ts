import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider';

/** Fetches an assistant's Client ID Metadata Document; each adapter gives one for its runtime. */
export type ClientMetadataFetch = ClientMetadataResourceFetch;

const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;

/**
 * Fetches a client's metadata document with the platform's own `fetch`.
 *
 * Only safe where the platform already refuses private and special-use
 * addresses for outbound requests, as Cloudflare Workers do. It adds HTTPS
 * only, no IP literals, no credentials and no redirects. Node-based adapters
 * use `@better-auth/cimd/node` instead, which pins the resolved address.
 */
export function platformFetchClientMetadata(
  fetch: typeof globalThis.fetch = globalThis.fetch,
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      IP_LITERAL.test(url.hostname)
    ) {
      throw new TypeError('client metadata must be fetched over HTTPS from a host name');
    }
    return fetch(url, { ...init, redirect: 'manual' });
  };
}
