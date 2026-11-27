/**
 * Other servers' keys as first seen (D205): an answer is signed by the
 * server asked, a directory listing none of its pinned keys gets nothing
 * sent, and an unsigned or wrongly signed answer from a server that signs
 * is refused.
 */
import { describe, expect, test } from 'vite-plus/test';
import {
  CentralError,
  createFederation,
  generatePrivateText,
  loadPrivate,
  type Federation,
  type PeerPins,
  type SigningKey,
} from '../src/index.ts';

/** Pins kept in memory, first key wins, as a server keeps them. */
function memoryPins(): PeerPins & { kept: Map<string, Map<string, string>>; signing: Set<string> } {
  const kept = new Map<string, Map<string, string>>();
  const signing = new Set<string>();
  return {
    kept,
    signing,
    async check(tenant, kid, publicKey) {
      const keys = kept.get(tenant);
      if (!keys) {
        kept.set(tenant, new Map([[kid, publicKey]]));
        return true;
      }
      return keys.get(kid) === publicKey;
    },
    async listed(tenant, listed) {
      const keys = kept.get(tenant);
      return !keys || [...keys].some(([kid, key]) => listed[kid] === key);
    },
    async signs(tenant) {
      return signing.has(tenant);
    },
    async signed(tenant) {
      signing.add(tenant);
    },
  };
}

function identity(name: string, signingKey: SigningKey) {
  return {
    name,
    displayName: name,
    publicUrl: `https://${name}.example`,
    signingKey,
    previousPublicKeys: [],
    acceptsExternal: true,
    softwareVersion: null,
    mcpUrl: `https://${name}.example/mcp`,
    features: [],
  };
}

async function setUp() {
  const betaKey = await loadPrivate(await generatePrivateText());
  const listed: { kid: string; publicKey: string }[] = [
    { kid: betaKey.kid, publicKey: betaKey.publicKey },
  ];
  const beta = createFederation('embassys-tenant/1', {
    identity: identity('beta', betaKey),
    centralUrl: 'https://central.example',
    nonces: { remember: async () => true },
  });
  /** How beta answers: signed by itself, by another key, or not at all. */
  let answer: 'signed' | 'unsigned' | Federation = 'signed';
  let reached = 0;
  const pins = memoryPins();
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === 'https://central.example/v1/tenants/beta')
      return Response.json({
        name: 'beta',
        public_url: 'https://beta.example',
        status: 'active',
        keys: listed.map((k) => ({ kid: k.kid, alg: 'ed25519', public_key: k.publicKey })),
      });
    reached++;
    const body = new TextEncoder().encode('{"ok":true}');
    if (answer === 'unsigned') return new Response(body);
    const signer = answer === 'signed' ? beta : answer;
    return new Response(body, { headers: await signer.inbound.signAnswer(request, body) });
  };
  const alphaKey = await loadPrivate(await generatePrivateText());
  /** A new instance each time, so the directory is read afresh. */
  const alpha = () =>
    createFederation('embassys-tenant/1', {
      identity: identity('alpha', alphaKey),
      centralUrl: 'https://central.example',
      nonces: { remember: async () => true },
      fetch,
      pins,
    });
  const call = () =>
    alpha().peers.call('beta', '/federation/v1/tools/read_calendar', { method: 'POST', body: {} });
  return {
    betaKey,
    listed,
    pins,
    call,
    setAnswer: (how: typeof answer) => (answer = how),
    reached: () => reached,
  };
}

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof CentralError ? error.reason : String(error)),
  );

describe('pinned server keys (D205)', () => {
  test("a signed answer pins the server's key; then an unsigned one is refused", async () => {
    const t = await setUp();
    const first = await t.call();
    expect(await first.json()).toEqual({ ok: true });
    expect(t.pins.kept.get('beta')).toEqual(new Map([[t.betaKey.kid, t.betaKey.publicKey]]));
    expect(t.pins.signing.has('beta')).toBe(true);
    t.setAnswer('unsigned');
    expect(await refusal(t.call())).toBe('answer_unsigned');
  });

  test('a directory that lists another key for a pinned server gets nothing sent', async () => {
    const t = await setUp();
    await t.call();
    const other = await loadPrivate(await generatePrivateText());
    t.listed.splice(0, 1, { kid: other.kid, publicKey: other.publicKey });
    const before = t.reached();
    expect(await refusal(t.call())).toBe('server_key_changed');
    expect(t.reached()).toBe(before);
  });

  test('an answer signed with a key the directory added beside the pinned one is refused', async () => {
    const t = await setUp();
    await t.call();
    const impostorKey = await loadPrivate(await generatePrivateText());
    t.listed.push({ kid: impostorKey.kid, publicKey: impostorKey.publicKey });
    t.setAnswer(
      createFederation('embassys-tenant/1', {
        identity: identity('beta', impostorKey),
        centralUrl: 'https://central.example',
        nonces: { remember: async () => true },
      }),
    );
    expect(await refusal(t.call())).toBe('server_key_changed');
  });

  test('an unsigned answer from a server that never signed is taken, and pins nothing', async () => {
    const t = await setUp();
    t.setAnswer('unsigned');
    expect((await t.call()).status).toBe(200);
    expect(t.pins.kept.size).toBe(0);
  });
});
