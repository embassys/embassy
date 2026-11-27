/**
 * Connecting this server to its owner's central account from its own admin
 * page, with no key to copy (Envoy's `portal/connect.py`, D165). The admin
 * goes to central's `/portal/connect` with this server's name and address, a
 * return address on it, a state and a PKCE challenge; once they press Allow,
 * central sends them back with a code, which only this server can trade, with
 * its verifier, for an API key of their account (`POST /v1/connect/token`).
 */
import type { Fetch } from './directory.ts';
import { b64url, utf8 } from './encoding.ts';
import { CentralError } from './federation.ts';

export const CONNECT_PATH = '/portal/connect';
export const CONNECT_TOKEN_PATH = '/v1/connect/token';

/** A PKCE verifier and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(verifier)));
  return { verifier, challenge: b64url(digest) };
}

/** Where the admin goes to connect this server, on central at `centralUrl`. */
export function connectUrl(
  centralUrl: string,
  ask: { name: string; address: string; redirectUri: string; state: string; challenge: string },
): string {
  const query = new URLSearchParams({
    name: ask.name,
    address: ask.address,
    redirect_uri: ask.redirectUri,
    state: ask.state,
    code_challenge: ask.challenge,
    code_challenge_method: 'S256',
  });
  return `${centralUrl.replace(/\/+$/, '')}${CONNECT_PATH}?${query}`;
}

/** What central answers for a code: a new API key of the account that allowed it. */
export interface Connected {
  apiKey: string;
  name: string;
  publicUrl: string;
  /** The account's email. */
  account: string;
}

/** Trades the code central sent back, once, for an API key; `CentralError` when refused. */
export async function exchangeConnectCode(
  centralUrl: string,
  input: { code: string; verifier: string },
  fetcher: Fetch,
): Promise<Connected> {
  const response = await fetcher(`${centralUrl.replace(/\/+$/, '')}${CONNECT_TOKEN_PATH}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: input.code, code_verifier: input.verifier }),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!response.ok)
    throw new CentralError(
      typeof body.error === 'string' ? body.error : 'central_error',
      response.status,
    );
  const text = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : '');
  if (!text('api_key') || !text('name') || !text('public_url'))
    throw new CentralError('answer_invalid', 502);
  return {
    apiKey: text('api_key'),
    name: text('name'),
    publicUrl: text('public_url'),
    account: text('account'),
  };
}
