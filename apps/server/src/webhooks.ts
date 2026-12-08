/**
 * Webhooks for MCP events: the callback
 * URLs an assistant may name, Standard Webhooks signing, and the signed
 * challenge a callback must echo before a subscription starts.
 *
 * Sending is a port (`PostWebhook`), since only the platform knows where a
 * name resolves: on Node a callback is reached only at a public address, the
 * one checked (`postWebhook` in `@embassys/runtime-node`); elsewhere `fetchWebhook` refuses
 * private address literals and relies on the platform's own egress (D60).
 */
import { b64url } from '@embassys/core';

/** Why a callback cannot be used; `reason` is safe to show and log. */
export class CallbackError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** What a callback answered: its status and at most 32 KiB of its body. */
export interface WebhookResponse {
  status: number;
  body: string;
}

/** Posts `body` to a checked callback URL with `headers`, following no redirect, within 10 seconds. */
export type PostWebhook = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<WebhookResponse>;

export const MAX_RESPONSE_BYTES = 32_768;
export const TIMEOUT_MS = 10_000;
/** What every webhook names itself as. */
export const USER_AGENT = 'Embassy-Webhooks/1';

/** A callback URL an assistant may name: HTTPS, no credentials, fragment or control characters. */
export function callbackUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new CallbackError('invalid_url');
  // Control characters and spaces, before the parser silently drops them.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f]/.test(value)) throw new CallbackError('invalid_url');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CallbackError('invalid_url');
  }
  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    value.includes('#') ||
    url.port === '0'
  )
    throw new CallbackError('invalid_url');
  return url.href;
}

/** The HMAC key in a `whsec_` secret: 24 to 64 bytes of standard base64. */
export function signingKey(secret: unknown): Uint8Array<ArrayBuffer> {
  if (typeof secret !== 'string' || secret.length > 94 || !secret.startsWith('whsec_'))
    throw new CallbackError('invalid_secret');
  const encoded = secret.slice(6);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0)
    throw new CallbackError('invalid_secret');
  const key = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  if (key.length < 24 || key.length > 64) throw new CallbackError('invalid_secret');
  return key;
}

/** Standard Webhooks headers for one message (`webhook-id`, `-timestamp`, `-signature`). */
export async function signedHeaders(
  secret: string,
  id: string,
  subscriptionId: string,
  body: string,
  timestamp = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
  const key = await crypto.subtle.importKey(
    'raw',
    signingKey(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, signed));
  return {
    'content-type': 'application/json',
    // Some receivers' edges refuse a request that names no client.
    'user-agent': USER_AGENT,
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${btoa(String.fromCharCode(...signature))}`,
    'x-mcp-subscription-id': subscriptionId,
  };
}

function hex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Checks that the callback answers for this subscriber: a signed, random,
 * single-use challenge it must echo with a 2xx.
 */
export async function verifyCallback(
  post: PostWebhook,
  url: string,
  secret: string,
  subscriptionId: string,
): Promise<void> {
  const challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const body = JSON.stringify({ type: 'verification', challenge });
  const id = `msg_verification_${hex(16)}`;
  const answer = await post(url, body, await signedHeaders(secret, id, subscriptionId, body));
  let echoed: unknown;
  try {
    echoed = (JSON.parse(answer.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = null;
  }
  if (answer.status < 200 || answer.status >= 300 || echoed !== challenge)
    throw new CallbackError('challenge_failed');
}

function octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return out.every((n) => n >= 0 && n <= 255) ? out : null;
}

/** The eight 16-bit groups of an IPv6 address, or null. */
function words(ip: string): number[] | null {
  let text = ip.replace(/^\[|\]$/g, '').split('%')[0]!;
  if (text.includes('.')) {
    // An IPv4 tail, as in ::ffff:192.0.2.1.
    const at = text.lastIndexOf(':');
    const four = octets(text.slice(at + 1));
    if (!four) return null;
    const high = ((four[0]! << 8) | four[1]!).toString(16);
    const low = ((four[2]! << 8) | four[3]!).toString(16);
    text = `${text.slice(0, at + 1)}${high}:${low}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(':') : []);
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array<string>(fill).fill('0'), ...rest];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

function publicV4([a, b, c]: number[]): boolean {
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a! >= 224 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/**
 * Whether an IP address is on the public internet, as Python's `is_global`
 * with some extra refusals: no private, loopback, link-local, shared,
 * documentation, multicast or reserved range, and no IPv4 hidden inside IPv6
 * (mapped, 6to4 or Teredo).
 */
export function isPublicAddress(ip: string): boolean {
  const four = octets(ip);
  if (four) return publicV4(four);
  const six = words(ip);
  if (!six) return false;
  // ::ffff:a.b.c.d
  if (six.slice(0, 5).every((w) => w === 0) && six[5] === 0xffff)
    return publicV4([six[6]! >> 8, six[6]! & 255, six[7]! >> 8, six[7]! & 255]);
  const first = six[0]!;
  // Global unicast is 2000::/3; within it 2001::/23 is IETF use (Teredo is 2001::/32),
  // 2001:db8::/32 documentation and 2002::/16 6to4.
  if ((first & 0xe000) !== 0x2000) return false;
  if (first === 0x2002) return false;
  if (first === 0x2001 && six[1]! < 0x0200) return false;
  if (first === 0x2001 && six[1] === 0x0db8) return false;
  return true;
}

/**
 * A destination refused because it is not public: what a platform's checked
 * lookup throws (`publicFetch` in `@embassys/runtime-node`) when a name has
 * an address that is not public, so the caller can tell it from a failed connection.
 */
export class BlockedAddress extends Error {
  readonly host: string;

  constructor(host: string) {
    super(`blocked address ${host}`);
    this.name = 'BlockedAddress';
    this.host = host;
  }
}

/** Whether a host name is an address literal or name that never leads anywhere public. */
export function privateHost(hostname: string): boolean {
  // `localhost.` is `localhost`: a name's trailing dots change nothing it leads to.
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (octets(host) || host.includes(':')) return !isPublicAddress(host);
  return false;
}

/** Reads at most `MAX_RESPONSE_BYTES` of a response. */
async function cappedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new CallbackError('response_too_large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(all);
}

/**
 * Posts through the platform's `fetch`, for a platform whose egress keeps it
 * off private networks (Cloudflare Workers): address literals and
 * `localhost` are refused here, names are left to the platform (D60).
 */
export function fetchWebhook(fetch: typeof globalThis.fetch): PostWebhook {
  return async (url, body, headers) => {
    const target = new URL(callbackUrl(url));
    if (privateHost(target.hostname)) throw new CallbackError('blocked_address');
    let response: Response;
    try {
      response = await fetch(target.href, {
        method: 'POST',
        body,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof CallbackError) throw error;
      const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
      if (error instanceof BlockedAddress || cause instanceof BlockedAddress)
        throw new CallbackError('blocked_address');
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new CallbackError('timeout');
      const code =
        cause && typeof cause === 'object' && 'code' in cause
          ? (cause as { code?: unknown }).code
          : undefined;
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA')
        throw new CallbackError('dns_failed');
      throw new CallbackError('connection_failed');
    }
    return { status: response.status, body: await cappedBody(response) };
  };
}
