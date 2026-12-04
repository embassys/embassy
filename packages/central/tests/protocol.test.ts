import { describe, expect, test } from 'vite-plus/test';
import {
  ALG_ML_DSA_65,
  HandshakeError,
  HandshakeV1,
  SignatureError,
  directoryEntry,
  generatePrivateText,
  handshakeDocument,
  keyAlg,
  keyId,
  loadPrivate,
  loadPublic,
  origin,
  parseAddress,
  parseCentralKeys,
  parseHandshake,
  sign,
  validName,
  verify,
  type SigningKey,
} from '../src/index.ts';
import vectors from './vectors.json' with { type: 'json' };

const NOW = 1_800_000_000;
const enc = new TextEncoder();

function nonceStore() {
  const seen = new Set<string>();
  return async (keyid: string, nonce: string) => {
    const key = `${keyid}|${nonce}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

describe('names and addresses', () => {
  test('names are short, lowercase and never contain a dot', () => {
    for (const good of ['acme', 'a1', 'my-team', 'x'.repeat(31)])
      expect(validName(good), good).toBe(true);
    for (const bad of [
      'a',
      'Acme',
      'acme.com',
      '-acme',
      'acme-',
      '1acme',
      'x'.repeat(32),
      '',
      'ac me',
    ]) {
      expect(validName(bad), bad).toBe(false);
    }
  });

  test('an address is a handle on this or another tenant and never an email', () => {
    expect(parseAddress('ann')).toEqual({ handle: 'ann', tenant: null });
    expect(parseAddress('@Ann')).toEqual({ handle: 'ann', tenant: null });
    expect(parseAddress('ann@acme')).toEqual({ handle: 'ann', tenant: 'acme' });
    expect(parseAddress('ann@acme.com')).toBeNull();
    expect(parseAddress('an@acme')).toBeNull();
    expect(parseAddress('ann@')).toBeNull();
  });
});

describe('keys', () => {
  test('a key round-trips and its id comes from the public key', async () => {
    const text = await generatePrivateText();
    const key = await loadPrivate(text);
    const again = await loadPrivate(text);
    expect(again.publicKey).toBe(key.publicKey);
    expect(key.kid).toBe(await keyId(key.publicKey));
    expect(key.kid).not.toBe((await loadPrivate(await generatePrivateText())).kid);
    await expect(loadPrivate('c2hvcnQ')).rejects.toThrow('32 bytes');
    await expect(loadPublic('c2hvcnQ')).rejects.toThrow('32 bytes');
  });
});

describe('interop with the reference implementation (Python)', () => {
  test('the same private key gives the same public key and key id', async () => {
    const key = await loadPrivate(vectors.private_key);
    expect(key.publicKey).toBe(vectors.public_key);
    expect(key.kid).toBe(vectors.kid);
  });

  test.each(vectors.calls)('$method $target_uri signs byte for byte like Python', async (call) => {
    const key = await loadPrivate(vectors.private_key);
    const headers = await sign(call.method, call.target_uri, enc.encode(call.body_utf8), {
      key,
      tenant: vectors.tenant,
      now: call.now,
      nonce: call.nonce,
    });
    // Ed25519 is deterministic, so equal headers mean an identical signature base.
    expect(headers).toEqual(call.headers);
  });

  test.each(vectors.calls)('$method $target_uri signed by Python verifies here', async (call) => {
    const publicKey = await loadPublic(vectors.public_key);
    const signed = await verify(
      call.method,
      call.target_uri,
      new Headers(call.headers),
      enc.encode(call.body_utf8),
      {
        lookup: async (tenant, kid) =>
          tenant === vectors.tenant && kid === vectors.kid ? publicKey : null,
        remember: nonceStore(),
        now: call.now + 10,
      },
    );
    expect(signed).toEqual({
      tenant: 'acme',
      kid: vectors.kid,
      created: call.now,
      nonce: call.nonce,
    });
  });

  test('the handshake document matches Python field for field', async () => {
    const parsed = await parseHandshake(vectors.handshake);
    expect(handshakeDocument(parsed)).toEqual(vectors.handshake);
  });
});

describe('signatures', () => {
  let key: SigningKey;
  const url = 'https://central.embassys.ai/v1/tenants';
  const body = enc.encode('{"a":1}');

  async function check(
    headers: Record<string, string>,
    overrides: { body?: Uint8Array<ArrayBuffer>; now?: number; url?: string; method?: string } = {},
  ) {
    const publicKey = await loadPublic(key.publicKey);
    return verify(
      overrides.method ?? 'POST',
      overrides.url ?? url,
      new Headers(headers),
      overrides.body ?? body,
      {
        lookup: async (_tenant, kid) => (kid === key.kid ? publicKey : null),
        remember: nonceStore(),
        now: overrides.now ?? NOW,
      },
    );
  }

  test('a signed call verifies, and any change to it is refused', async () => {
    key = await loadPrivate(await generatePrivateText());
    const headers = await sign('POST', url, body, { key, tenant: 'acme', now: NOW });
    await expect(check(headers)).resolves.toMatchObject({ tenant: 'acme', kid: key.kid });
    const reason = (promise: Promise<unknown>) =>
      promise.then(
        () => 'accepted',
        (error: unknown) => (error instanceof SignatureError ? error.reason : String(error)),
      );
    expect(await reason(check(headers, { body: enc.encode('{"a":2}') }))).toBe('digest_mismatch');
    expect(await reason(check(headers, { url: url + '/x' }))).toBe('signature_invalid');
    expect(await reason(check(headers, { method: 'PUT' }))).toBe('signature_invalid');
    expect(await reason(check(headers, { now: NOW + 301 }))).toBe('signature_expired');
    expect(await reason(check(headers, { now: NOW - 61 }))).toBe('signature_from_future');
    expect(await reason(check({ ...headers, Signature: 'nope' }))).toBe('signature_malformed');
    const { Signature: _dropped, ...unsigned } = headers;
    expect(await reason(check(unsigned))).toBe('signature_missing');
  });

  test('a nonce is accepted once, and only after the signature holds', async () => {
    key = await loadPrivate(await generatePrivateText());
    const publicKey = await loadPublic(key.publicKey);
    const remember = nonceStore();
    const options = { lookup: async () => publicKey, remember, now: NOW };
    const headers = await sign('POST', url, body, { key, tenant: 'acme', now: NOW });
    await verify('POST', url, new Headers(headers), body, options);
    await expect(verify('POST', url, new Headers(headers), body, options)).rejects.toMatchObject({
      reason: 'signature_replayed',
    });
  });

  test('an unknown key is refused', async () => {
    key = await loadPrivate(await generatePrivateText());
    const headers = await sign('POST', url, body, { key, tenant: 'acme', now: NOW });
    await expect(
      verify('POST', url, new Headers(headers), body, {
        lookup: async () => null,
        remember: nonceStore(),
        now: NOW,
      }),
    ).rejects.toMatchObject({ reason: 'unknown_key' });
  });
});

describe('handshake', () => {
  test('an address must be a bare HTTPS origin', () => {
    expect(origin('https://Acme.Example.com/')).toBe('https://acme.example.com');
    expect(origin('https://acme.example.com:443')).toBe('https://acme.example.com');
    expect(origin('https://acme.example.com:8443')).toBe('https://acme.example.com:8443');
    expect(origin('http://localhost:8787', { allowHttp: true })).toBe('http://localhost:8787');
    const reason = (url: string) => {
      try {
        origin(url);
        return 'accepted';
      } catch (error) {
        return (error as HandshakeError).reason;
      }
    };
    expect(reason('http://acme.example.com')).toBe('address_not_https');
    expect(reason('https://acme.example.com/app')).toBe('address_has_path');
    expect(reason('https://acme.example.com/.')).toBe('address_has_path');
    expect(reason('https://acme.example.com?x=1')).toBe('address_has_path');
    expect(reason('https://user:pw@acme.example.com')).toBe('address_invalid');
    expect(reason('not a url')).toBe('address_invalid');
  });

  test('a handshake with a wrong key id or protocol is refused', async () => {
    const good = structuredClone(vectors.handshake);
    await expect(parseHandshake({ ...good, protocol: 'other/1' })).rejects.toMatchObject({
      reason: 'not_a_tenant',
    });
    await expect(parseHandshake({ ...good, name: 'Acme' })).rejects.toMatchObject({
      reason: 'name_invalid',
    });
    await expect(
      parseHandshake({ ...good, keys: [{ ...good.keys[0], kid: 'wrongkid' }] }),
    ).rejects.toMatchObject({ reason: 'key_id_mismatch' });
  });

  test('one schema writes the handshake and reads it, leniently past its protocol', async () => {
    const good = structuredClone(vectors.handshake);
    const read = await parseHandshake({
      ...good,
      display_name: '',
      auth: 'none',
      keys: [...good.keys, { kid: 'x', alg: 'rsa', public_key: 'y' }, 'junk'],
      accepts_external: 'no',
      features: ['handshake/1', 2],
      software_version: 3,
      mcp_url: null,
    });
    expect(read).toMatchObject({
      displayName: 'acme',
      auth: null,
      keys: { [good.keys[0]!.kid]: good.keys[0]!.public_key },
      acceptsExternal: true,
      features: ['handshake/1'],
      softwareVersion: null,
      mcpUrl: null,
    });
    // Where the apps sign in comes from the tenant; a document always parses with the schema.
    const own = handshakeDocument({ ...read, auth: { mobileStart: '/m', webLogin: '/w' } });
    expect(own.auth).toEqual({ mobile_start: '/m', web_login: '/w' });
    expect(HandshakeV1.parse(own)).toEqual(own);
    await expect(parseHandshake([good])).rejects.toMatchObject({ reason: 'not_a_tenant' });
  });

  test('signs, verifies, and publishes ml-dsa-65 federation keys alongside ed25519', async () => {
    const mlSeedText = await generatePrivateText(ALG_ML_DSA_65);
    expect(mlSeedText.startsWith('mldsa65:')).toBe(true);
    const mlKey = await loadPrivate(mlSeedText);
    expect(mlKey.alg).toBe(ALG_ML_DSA_65);
    expect(keyAlg(mlKey.publicKey)).toBe(ALG_ML_DSA_65);
    expect(mlKey.kid).toBe(await keyId(mlKey.publicKey));

    const body = new TextEncoder().encode(JSON.stringify({ name: 'acme' }));
    const headers = await sign('POST', 'https://central.example/v1/tenants', body, {
      key: mlKey,
      tenant: 'acme',
      now: NOW,
    });
    expect(headers['Signature-Input']).toContain(';alg="ml-dsa-65"');

    const verified = await verify(
      'POST',
      'https://central.example/v1/tenants',
      new Headers(headers),
      body,
      {
        lookup: async (tenant, kid) =>
          tenant === 'acme' && kid === mlKey.kid ? loadPublic(mlKey.publicKey) : null,
        remember: async () => true,
        now: NOW,
      },
    );
    expect(verified).toMatchObject({ tenant: 'acme', kid: mlKey.kid });

    // Algorithm mismatch between Signature-Input header and looked-up key is refused.
    const edKey = await loadPrivate(vectors.private_key);
    await expect(
      verify('POST', 'https://central.example/v1/tenants', new Headers(headers), body, {
        lookup: async () => loadPublic(edKey.publicKey),
        remember: async () => true,
        now: NOW,
      }),
    ).rejects.toMatchObject({ reason: 'signature_invalid' });

    // Dual-algorithm handshake and directory entry round-trip cleanly.
    const doc = handshakeDocument({
      name: 'acme',
      displayName: 'Acme',
      publicUrl: 'https://acme.example.com',
      keys: { [edKey.kid]: edKey.publicKey, [mlKey.kid]: mlKey.publicKey },
      acceptsExternal: true,
      features: [],
      softwareVersion: '0.62.0',
      mcpUrl: 'https://acme.example.com/mcp',
    });
    expect(doc.keys.map((k) => k.alg).sort()).toEqual(['ed25519', 'ml-dsa-65']);
    const parsed = await parseHandshake(doc);
    expect(Object.keys(parsed.keys).sort()).toEqual([edKey.kid, mlKey.kid].sort());

    // A key whose stated alg disagrees with its raw byte length is rejected.
    await expect(
      parseHandshake({
        ...doc,
        keys: [{ kid: mlKey.kid, alg: 'ed25519', public_key: mlKey.publicKey }],
      }),
    ).rejects.toMatchObject({ reason: 'key_invalid' });

    const dir = directoryEntry({
      name: 'acme',
      display_name: 'Acme',
      public_url: 'https://acme.example.com',
      status: 'active',
      keys: doc.keys,
    });
    expect(dir.tenant.keys[mlKey.kid]).toBe(mlKey.publicKey);
    expect(dir.tenant.keys[edKey.kid]).toBe(edKey.publicKey);

    const centralKeys = await parseCentralKeys(
      {
        issuer: 'https://central.example',
        name: 'embassys-central',
        keys: [
          {
            kid: mlKey.kid,
            alg: 'ml-dsa-65',
            public_key: mlKey.publicKey,
            not_before: '2026-01-01T00:00:00Z',
            not_after: '2027-01-01T00:00:00Z',
          },
        ],
      },
      { issuer: 'https://central.example' },
    );
    expect(centralKeys.get(mlKey.kid)?.publicKey).toBe(mlKey.publicKey);
  });
});
