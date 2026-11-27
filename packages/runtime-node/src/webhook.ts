/**
 * MCP event webhooks from Node (D60): the name is
 * resolved once, every address it has must be public, and the connection
 * goes to the address checked, keeping the name for TLS and `Host`, so a
 * second lookup cannot lead it elsewhere. No redirect is followed, the whole
 * send has 10 seconds and the answer at most 32 KiB.
 */
import { lookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import {
  CallbackError,
  callbackUrl,
  isPublicAddress,
  MAX_RESPONSE_BYTES,
  TIMEOUT_MS,
  type PostWebhook,
} from '@embassys/server';

/** Resolves like `dns.lookup`, refusing a name with any address that is not public. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, family: options.family ?? 0 }, (error, addresses) => {
    if (error) return callback(new CallbackError('dns_failed') as NodeJS.ErrnoException, '', 4);
    const all = addresses as LookupAddress[];
    if (!all.length || all.some((a) => !isPublicAddress(a.address)))
      return callback(new CallbackError('blocked_address') as NodeJS.ErrnoException, '', 4);
    if (options.all) return (callback as (e: null, a: LookupAddress[]) => void)(null, all);
    callback(null, all[0]!.address, all[0]!.family);
  });
};

export const postWebhook: PostWebhook = (url, body, headers) =>
  new Promise((resolve, reject) => {
    const target = new URL(callbackUrl(url));
    const fail = (error: unknown) =>
      reject(error instanceof CallbackError ? error : new CallbackError('connection_failed'));
    const timer = setTimeout(() => {
      sent.destroy(new CallbackError('timeout'));
    }, TIMEOUT_MS);
    const sent = request(
      target,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        lookup: publicLookup,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy(new CallbackError('response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => {
          clearTimeout(timer);
          fail(error);
        });
        response.on('end', () => {
          clearTimeout(timer);
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    sent.on('error', (error) => {
      clearTimeout(timer);
      fail(error);
    });
    sent.end(body);
  });
