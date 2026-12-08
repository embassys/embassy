/**
 * Checked DNS lookup for Node sockets (D60, D243): resolves a hostname once,
 * refuses the name if any resolved address is not allowed, and hands the
 * socket only the addresses it checked.
 */
import { lookup, type LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { BlockedAddress, CallbackError, isPublicAddress } from '@embassys/server';

/** Resolves a name to all its addresses, as `dns.lookup` with `all`. */
export type Resolve = (hostname: string, family: number) => Promise<LookupAddress[]>;

const resolveWithDns: Resolve = (hostname, family) =>
  new Promise((resolve, reject) =>
    lookup(hostname, { all: true, family }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    ),
  );

/**
 * A lookup for Node's sockets that resolves once, refuses the name with
 * `BlockedAddress` unless every address is allowed, and hands the socket only
 * the addresses it checked.
 */
export function checkedLookup(
  resolve: Resolve = resolveWithDns,
  allowed: (address: string) => boolean = isPublicAddress,
): LookupFunction {
  return (hostname, options, callback) => {
    const family =
      options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : (options.family ?? 0);
    resolve(hostname, family).then(
      (all) => {
        if (!all.length || all.some((a) => !allowed(a.address)))
          return callback(new BlockedAddress(hostname) as NodeJS.ErrnoException, '', 4);
        if (options.all) return (callback as (e: null, a: LookupAddress[]) => void)(null, all);
        callback(null, all[0]!.address, all[0]!.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 4),
    );
  };
}

const lookupPublic = checkedLookup();

/** Resolves like `dns.lookup`, refusing a name with any address that is not public. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookupPublic(hostname, options, (error, address, family) => {
    if (error) {
      const mapped =
        error instanceof BlockedAddress
          ? new CallbackError('blocked_address')
          : new CallbackError('dns_failed');
      return callback(mapped as NodeJS.ErrnoException, '', 4);
    }
    (callback as (e: null, a: unknown, f?: number) => void)(null, address, family);
  });
};
