// Central's published keys, and checking that a call came from central.
import { describe, expect, test } from 'vite-plus/test';
import {
  CENTRAL_KEYS_PATH,
  CENTRAL_NAME,
  CentralKeys,
  Directory,
  HandshakeError,
  SignatureError,
  generatePrivateText,
  loadPrivate,
  parseCentralKeys,
  sign,
  validName,
  verifyCentral,
  type SharedCache,
  type SigningKey,
} from '../src/index.ts';
import { MAX_NAMES } from '../src/directory.ts';

const NOW = 1_800_000_000;
const DAY = 86_400;
const CENTRAL = 'https://central.test';
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('Z', '+00:00');

interface Published {
  key: SigningKey;
  notBefore: number;
  notAfter: number;
}

/** Central's key document, as central writes it. */
function document(entries: Published[], issuer = CENTRAL) {
  return {
    issuer,
    name: CENTRAL_NAME,
    keys: [...entries]
      .sort((a, b) => a.notBefore - b.notBefore)
      .map(({ key, notBefore, notAfter }) => ({
        kid: key.kid,
        alg: 'ed25519',
        public_key: key.publicKey,
        status: NOW < notBefore ? 'next' : NOW < notAfter ? 'current' : 'retired',
        not_before: iso(notBefore),
        not_after: iso(notAfter),
      })),
  };
}

class Served {
  fetches = 0;
  down = false;
  entries: Published[];
  constructor(entries: Published[]) {
    this.entries = entries;
  }
  fetch = async (input: Request | string | URL) => {
    expect(input instanceof Request ? input.url : input.toString()).toBe(
      CENTRAL + CENTRAL_KEYS_PATH,
    );
    this.fetches += 1;
    if (this.down) return new Response('', { status: 503 });
    return Response.json(document(this.entries));
  };
}

const newKey = async () => loadPrivate(await generatePrivateText());

function nonces() {
  const seen = new Set<string>();
  return async (keyid: string, nonce: string) => {
    if (seen.has(`${keyid} ${nonce}`)) return false;
    seen.add(`${keyid} ${nonce}`);
    return true;
  };
}

async function signedBy(key: SigningKey, tenant = CENTRAL_NAME) {
  const url = 'https://acme.example.com/federation/v1/admin/settings';
  const body = new TextEncoder().encode('{"a":1}');
  const headers = new Headers(await sign('PUT', url, body, { key, tenant, now: NOW }));
  return { url, headers, body };
}

describe('central keys', () => {
  test('the central name is a valid name, which central itself reserves', () => {
    expect(validName(CENTRAL_NAME)).toBe(true);
  });

  test('the document parses back; another issuer or a wrong kid is refused', async () => {
    const now = await newKey();
    const body = document([{ key: now, notBefore: NOW - DAY, notAfter: NOW + DAY }]);
    const parsed = await parseCentralKeys(body, { issuer: CENTRAL });
    expect(parsed.get(now.kid)?.notAfter).toBe(NOW + DAY);
    await expect(parseCentralKeys(body, { issuer: 'https://other.test' })).rejects.toMatchObject({
      reason: 'issuer_mismatch',
    });
    body.keys[0]!.kid = 'x'.repeat(12);
    await expect(parseCentralKeys(body, { issuer: CENTRAL })).rejects.toMatchObject({
      reason: 'key_id_mismatch',
    });
    await expect(parseCentralKeys({ name: 'acme' }, { issuer: CENTRAL })).rejects.toBeInstanceOf(
      HandshakeError,
    );
  });

  test('a call central signed with its current key verifies once', async () => {
    const key = await newKey();
    const served = new Served([{ key, notBefore: NOW - DAY, notAfter: NOW + DAY }]);
    const keys = new CentralKeys(CENTRAL, { fetch: served.fetch });
    const remember = nonces();
    const { url, headers, body } = await signedBy(key);
    const found = await verifyCentral('PUT', url, headers, body, { keys, remember, now: NOW });
    expect(found).toMatchObject({ tenant: CENTRAL_NAME, kid: key.kid });
    await expect(
      verifyCentral('PUT', url, headers, body, { keys, remember, now: NOW }),
    ).rejects.toMatchObject({ reason: 'signature_replayed' });
  });

  test('only central may sign as central', async () => {
    const key = await newKey();
    const served = new Served([{ key, notBefore: NOW - DAY, notAfter: NOW + DAY }]);
    const keys = new CentralKeys(CENTRAL, { fetch: served.fetch });
    const asAcme = await signedBy(key, 'acme');
    await expect(
      verifyCentral('PUT', asAcme.url, asAcme.headers, asAcme.body, {
        keys,
        remember: nonces(),
        now: NOW,
      }),
    ).rejects.toMatchObject({ reason: 'not_central' });
    // A key central doesn't publish is unknown, however it is named.
    const stranger = await signedBy(await newKey());
    await expect(
      verifyCentral('PUT', stranger.url, stranger.headers, stranger.body, {
        keys,
        remember: nonces(),
        now: NOW,
      }),
    ).rejects.toMatchObject({ reason: 'unknown_key' });
  });

  test('a key verifies only inside its window', async () => {
    const upcoming = await newKey();
    const retired = await newKey();
    const served = new Served([
      { key: upcoming, notBefore: NOW + DAY, notAfter: NOW + 3 * DAY },
      { key: retired, notBefore: NOW - 3 * DAY, notAfter: NOW - DAY },
    ]);
    const keys = new CentralKeys(CENTRAL, { fetch: served.fetch, clock: () => 1000 });
    expect(await keys.key(upcoming.kid, { now: NOW })).toBeNull();
    expect(await keys.key(retired.kid, { now: NOW })).toBeNull();
    // Once its time comes, the next key verifies from the copy already held.
    const fetches = served.fetches;
    expect(await keys.key(upcoming.kid, { now: NOW + 2 * DAY })).not.toBeNull();
    expect(served.fetches).toBe(fetches);
  });

  test('an unknown key is fetched again at most every 30 seconds', async () => {
    const first = await newKey();
    const second = await newKey();
    const served = new Served([{ key: first, notBefore: NOW - DAY, notAfter: NOW + DAY }]);
    let clock = 1000;
    const keys = new CentralKeys(CENTRAL, { fetch: served.fetch, clock: () => clock });
    expect(await keys.key(first.kid, { now: NOW })).not.toBeNull();
    expect(served.fetches).toBe(1);
    // Central rotated early: the new key is fetched on first sight...
    served.entries = [{ key: second, notBefore: NOW - DAY, notAfter: NOW + DAY }];
    clock += 30;
    expect(await keys.key(second.kid, { now: NOW })).not.toBeNull();
    expect(served.fetches).toBe(2);
    // ...but a key nobody publishes doesn't make every call fetch again.
    const stranger = (await newKey()).kid;
    expect(await keys.key(stranger, { now: NOW })).toBeNull();
    expect(await keys.key(stranger, { now: NOW })).toBeNull();
    expect(served.fetches).toBe(2);
  });

  test('through an outage the keys already known keep verifying', async () => {
    const key = await newKey();
    const served = new Served([{ key, notBefore: NOW - DAY, notAfter: NOW + DAY }]);
    let clock = 1000;
    const keys = new CentralKeys(CENTRAL, { fetch: served.fetch, clock: () => clock });
    expect(await keys.key(key.kid, { now: NOW })).not.toBeNull();
    served.down = true;
    clock += 301;
    expect(await keys.key(key.kid, { now: NOW })).not.toBeNull();
    // With nothing known, an outage is an error the verifier reports.
    const fresh = new CentralKeys(CENTRAL, { fetch: served.fetch });
    await expect(fresh.key(key.kid, { now: NOW })).rejects.toBeInstanceOf(HandshakeError);
    const { url, headers, body } = await signedBy(key);
    const failure = await verifyCentral('PUT', url, headers, body, {
      keys: new CentralKeys(CENTRAL, { fetch: served.fetch }),
      remember: nonces(),
      now: NOW,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SignatureError);
    expect(failure).toMatchObject({ reason: 'central_keys_unavailable' });
  });
});

/** A cache shared by instances, recording each lifetime it was given. */
function sharedCache() {
  const values = new Map<string, string>();
  const ttls = new Map<string, number>();
  const cache: SharedCache = {
    get: async (key) => values.get(key) ?? null,
    set: async (key, value, ttl) => {
      values.set(key, value);
      ttls.set(key, ttl);
    },
  };
  return { cache, values, ttls };
}

describe('a shared cache', () => {
  test('lets one instance’s copy of central’s keys serve another, until a key is new', async () => {
    const first = await newKey();
    const served = new Served([{ key: first, notBefore: NOW - DAY, notAfter: NOW + DAY }]);
    const { cache, ttls } = sharedCache();
    let clock = 1000;
    const one = new CentralKeys(CENTRAL, { fetch: served.fetch, cache, clock: () => clock });
    const two = new CentralKeys(CENTRAL, { fetch: served.fetch, cache, clock: () => clock });
    expect(await one.key(first.kid, { now: NOW })).not.toBeNull();
    expect(await two.key(first.kid, { now: NOW })).not.toBeNull();
    expect(served.fetches).toBe(1);
    expect([...ttls.values()]).toEqual([300]);
    // A key not in the shared copy is fetched from central, and shared again.
    const second = await newKey();
    served.entries.push({ key: second, notBefore: NOW - DAY, notAfter: NOW + DAY });
    clock += 30;
    expect(await two.key(second.kid, { now: NOW })).not.toBeNull();
    expect(served.fetches).toBe(2);
    const three = new CentralKeys(CENTRAL, { fetch: served.fetch, cache });
    expect(await three.key(second.kid, { now: NOW })).not.toBeNull();
    expect(served.fetches).toBe(2);
  });

  test('lets one instance’s directory lookup serve another, and a cache failure is a miss', async () => {
    let fetches = 0;
    const fetch = async (input: Request | string | URL) => {
      fetches += 1;
      const url = input instanceof Request ? input.url : input.toString();
      if (!url.endsWith('/acme')) return new Response('', { status: 404 });
      return Response.json({
        name: 'acme',
        public_url: 'https://acme.example.com',
        status: 'active',
        keys: [],
      });
    };
    const { cache, ttls } = sharedCache();
    expect((await new Directory(CENTRAL, { fetch, cache }).tenant('acme'))?.status).toBe('active');
    expect((await new Directory(CENTRAL, { fetch, cache }).tenant('acme'))?.status).toBe('active');
    expect(await new Directory(CENTRAL, { fetch, cache }).tenant('nobody')).toBeNull();
    expect(await new Directory(CENTRAL, { fetch, cache }).tenant('nobody')).toBeNull();
    expect(fetches).toBe(2);
    expect([...ttls.values()]).toEqual([600, 60]);
    const down: SharedCache = {
      get: () => Promise.reject(new Error('down')),
      set: () => Promise.reject(new Error('down')),
    };
    expect((await new Directory(CENTRAL, { fetch, cache: down }).tenant('acme'))?.status).toBe(
      'active',
    );
  });

  test('keeps at most MAX_NAMES names in memory, dropping the oldest', async () => {
    const asked: string[] = [];
    const fetch = async (input: Request | string | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      asked.push(url.slice(url.lastIndexOf('/') + 1));
      return new Response('', { status: 404 });
    };
    const directory = new Directory(CENTRAL, { fetch });
    await directory.tenant('acme');
    await directory.tenant('acme');
    expect(asked).toEqual(['acme']);
    for (let i = 0; i < MAX_NAMES; i++) await directory.tenant(`n${i}`);
    // The newest are still known; the oldest was dropped and is asked again.
    await directory.tenant(`n${MAX_NAMES - 1}`);
    expect(asked).toHaveLength(MAX_NAMES + 1);
    await directory.tenant('acme');
    expect(asked.at(-1)).toBe('acme');
    expect(asked).toHaveLength(MAX_NAMES + 2);
  });
});
