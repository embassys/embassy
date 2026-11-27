/**
 * Other servers' keys as this server first saw them (D205): the first key
 * a server signs a call or an answer with is pinned, and a different one
 * later is refused, and kept for the admin page, until the admin trusts
 * it. A server that signed its answers once must sign every one after. A
 * directory that lists none of a pinned server's keys gets nothing sent there.
 */
import type { PeerPins } from '@embassys/central';
import type { PeerKeyStore } from '@embassys/storage';
import type { Log } from './log.ts';

export function peerPins(store: PeerKeyStore, log: Log, now = () => new Date()): PeerPins {
  const pinned = async (tenant: string) =>
    (await store.keys(tenant)).filter((key) => key.status === 'pinned');
  const refused = async (tenant: string, kid: string, publicKey: string) => {
    await store.refuse(tenant, kid, publicKey, now());
    log.warn('federation.key_changed', { server: tenant, kid });
  };
  return {
    async check(tenant, kid, publicKey) {
      const kept = await pinned(tenant);
      if (kept.length === 0 || kept.some((k) => k.kid === kid && k.publicKey === publicKey)) {
        await store.pin(tenant, kid, publicKey, now());
        return true;
      }
      await refused(tenant, kid, publicKey);
      return false;
    },
    async listed(tenant, keys) {
      const kept = await pinned(tenant);
      if (kept.length === 0 || kept.some((k) => keys[k.kid] === k.publicKey)) return true;
      for (const [kid, publicKey] of Object.entries(keys)) await refused(tenant, kid, publicKey);
      return false;
    },
    async signs(tenant) {
      return (await pinned(tenant)).some((k) => k.signs);
    },
    signed: (tenant) => store.signs(tenant),
  };
}
