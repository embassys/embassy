/**
 * A person's root and devices (D198): the first device sets the root, others
 * join with the root's vouch, each gets back only its own copy of the secret,
 * and the server keeps neither the secret nor a copy it can open.
 */
import {
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  joinCode,
  makeSecret,
  openWith,
  rootOf,
  sealTo,
  vouch,
  type Root,
  type Secret,
} from '@embassys/keys';
import { testStorage } from '@embassys/storage-postgres/testing';
import type { Hono } from 'hono';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createEmbassy } from '../src/index.ts';
import { Browser, SECRET, setUp } from './helpers.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let app: Hono;
const owner = new Browser(() => app);
let ownerId: string;
/** The owner's secret and root, set by the first test. */
let secret: Secret;
let root: Root;

/** Nothing here reaches another host. */
async function offline(): Promise<Response> {
  return new Response('unexpected', { status: 599 });
}

beforeAll(async () => {
  harness = await testStorage();
  ({ app } = await createEmbassy({
    secret: SECRET,
    storage: harness.storage,
    platform: { fetch: offline, fetchClientMetadata: offline },
  }));
  await setUp(owner);
  ownerId = ((await (await owner.request('/v1/me')).json()) as { id: string }).id;
});
afterAll(() => harness.close());

/** A device of `userId`'s: a passkey, a key from its PRF, vouched by `root`, with its copy of `secret`. */
async function newDevice(userId: string, secret: Secret, root: Root, name = 'Laptop') {
  const credentialId = await harness.addPasskey(userId);
  const key = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
  const body = {
    credential_id: credentialId,
    name,
    public_key: key.publicKey,
    vouch: await vouch(root, deviceStatement({ userId, credentialId, publicKey: key.publicKey })),
    root_copy: await sealTo(
      key.publicKey,
      new TextEncoder().encode(secret),
      contexts.device(userId, credentialId),
    ),
  };
  return { key, body, credentialId };
}

const keysOf = async (browser: Browser) =>
  (await (await browser.request('/v1/keys')).json()) as {
    root: { vouch_public_key: string } | null;
    devices: { id: string; name: string; credential_id: string }[];
    join: { name: string; credential_id: string; public_key: string } | null;
  };

test('the first device sets the root and gets back its own copy of the secret', async () => {
  expect(await keysOf(owner)).toEqual({ root: null, devices: [], join: null });
  secret = await makeSecret();
  root = await rootOf(secret);
  const phone = await newDevice(ownerId, secret, root, 'Phone');
  const made = await owner.json('/v1/keys/root', {
    vouch_public_key: root.vouchPublicKey,
    lock_public_key: root.lock.publicKey,
    device: phone.body,
  });
  expect(made.status).toBe(201);
  const device = (await made.json()) as { id: string; name: string };
  expect(device.name).toBe('Phone');
  expect(await keysOf(owner)).toMatchObject({
    root: { vouch_public_key: root.vouchPublicKey },
    devices: [{ id: device.id, credential_id: phone.credentialId }],
  });

  const copy = (await (await owner.request(`/v1/keys/devices/${device.id}/root`)).json()) as {
    root_copy: string;
  };
  const opened = await openWith(
    phone.key,
    copy.root_copy,
    contexts.device(ownerId, phone.credentialId),
  );
  expect(new TextDecoder().decode(opened)).toBe(secret);

  // The database holds neither the secret nor the copy as the device locked it.
  const dump = JSON.stringify(
    await Promise.all(
      ['root_keys', 'device_keys', 'passkey'].map((table) =>
        harness.db.execute(`select * from ${table}`),
      ),
    ),
  );
  expect(dump).toContain(phone.credentialId);
  expect(dump).not.toContain(secret);
  expect(dump).not.toContain(phone.body.root_copy);

  // A second root is refused once a device holds the first.
  const other = await rootOf(await makeSecret());
  const again = await owner.json('/v1/keys/root', {
    vouch_public_key: other.vouchPublicKey,
    lock_public_key: other.lock.publicKey,
    device: (await newDevice(ownerId, secret, other)).body,
  });
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ reason: 'root_exists' });
});

test('another device joins only with the root’s vouch and a passkey of the person’s own', async () => {
  const { root: kept } = await keysOf(owner);
  expect(kept).not.toBeNull();
  // The secret is the device's to know; a wrong one is refused.
  const wrong = await rootOf(await makeSecret());
  const forged = await owner.json(
    '/v1/keys/devices',
    (await newDevice(ownerId, await makeSecret(), wrong)).body,
  );
  expect(forged.status).toBe(422);
  expect(await forged.json()).toMatchObject({ reason: 'vouch_invalid' });

  const notTheirs = {
    ...(await newDevice(ownerId, await makeSecret(), wrong)).body,
    credential_id: 'nobody',
  };
  const refused = await owner.json('/v1/keys/devices', notTheirs);
  expect(refused.status).toBe(422);
  expect(await refused.json()).toMatchObject({ reason: 'passkey_not_found' });

  // With the owner's secret, a second device joins and opens its own copy.
  const laptop = await newDevice(ownerId, secret, root, 'Laptop');
  const joined = await owner.json('/v1/keys/devices', laptop.body);
  expect(joined.status).toBe(201);
  const { id } = (await joined.json()) as { id: string };
  const copy = (await (await owner.request(`/v1/keys/devices/${id}/root`)).json()) as {
    root_copy: string;
  };
  const opened = await openWith(
    laptop.key,
    copy.root_copy,
    contexts.device(ownerId, laptop.credentialId),
  );
  expect(new TextDecoder().decode(opened)).toBe(secret);
  const twice = await owner.json('/v1/keys/devices', laptop.body);
  expect(twice.status).toBe(409);
  expect(await twice.json()).toMatchObject({ reason: 'device_exists' });
  expect((await keysOf(owner)).devices.map((d) => d.name)).toEqual(['Phone', 'Laptop']);
});

test('a new device asks to join and one the person has approves it with the code (D206)', async () => {
  const tablet = await newDevice(ownerId, secret, root, 'Tablet');
  const ask = {
    credential_id: tablet.credentialId,
    name: 'Tablet',
    public_key: tablet.key.publicKey,
  };
  // Only a passkey of the person's own that is not a device yet asks.
  const notTheirs = await owner.json('/v1/keys/join', { ...ask, credential_id: 'nobody' });
  expect(notTheirs.status).toBe(422);
  expect(await notTheirs.json()).toMatchObject({ reason: 'passkey_not_found' });
  const laptop = (await keysOf(owner)).devices.find((d) => d.name === 'Laptop')!;
  const already = await owner.json('/v1/keys/join', {
    ...ask,
    credential_id: laptop.credential_id,
  });
  expect(already.status).toBe(409);
  expect(await already.json()).toMatchObject({ reason: 'device_exists' });
  const stranger = new Browser(() => app);
  expect((await stranger.json('/v1/keys/join', ask)).status).toBe(401);

  const asked = await owner.json('/v1/keys/join', ask);
  expect(asked.status).toBe(201);
  expect(await asked.json()).toMatchObject({ name: 'Tablet', expires_at: expect.any(String) });
  // A device sees the ask and works out the same code the tablet shows.
  const { join } = await keysOf(owner);
  expect(join).toMatchObject(ask);
  expect(
    await joinCode({
      userId: ownerId,
      credentialId: join!.credential_id,
      publicKey: join!.public_key,
    }),
  ).toBe(
    await joinCode({
      userId: ownerId,
      credentialId: tablet.credentialId,
      publicKey: tablet.key.publicKey,
    }),
  );

  // Approving is adding it, with the root's vouch and the secret locked to it.
  expect((await owner.json('/v1/keys/devices', tablet.body)).status).toBe(201);
  expect((await keysOf(owner)).join).toBeNull();

  // Declining ends an ask.
  const phone = await newDevice(ownerId, secret, root, 'Phone 2');
  await owner.json('/v1/keys/join', {
    credential_id: phone.credentialId,
    name: 'Phone 2',
    public_key: phone.key.publicKey,
  });
  expect((await keysOf(owner)).join?.name).toBe('Phone 2');
  expect((await owner.request('/v1/keys/join', { method: 'DELETE' })).status).toBe(204);
  expect((await keysOf(owner)).join).toBeNull();
});

test('a phone app’s key is a device with no passkey (D223)', async () => {
  const appDevice = async (credentialId: string, name: string) => {
    const key = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
    const statement = deviceStatement({ userId: ownerId, credentialId, publicKey: key.publicKey });
    return {
      key,
      body: {
        kind: 'app',
        credential_id: credentialId,
        name,
        public_key: key.publicKey,
        vouch: await vouch(root, statement),
        root_copy: await sealTo(
          key.publicKey,
          new TextEncoder().encode(secret),
          contexts.device(ownerId, credentialId),
        ),
      },
    };
  };
  // With the secret typed in, the app adds its key as it is.
  const iphone = await appDevice('app-iphone', 'iPhone');
  const added = await owner.json('/v1/keys/devices', iphone.body);
  expect(added.status).toBe(201);
  const { id } = (await added.json()) as { id: string };
  expect((await keysOf(owner)).devices.find((d) => d.id === id)).toMatchObject({
    kind: 'app',
    credential_id: 'app-iphone',
  });
  const copy = (await (await owner.request(`/v1/keys/devices/${id}/root`)).json()) as {
    root_copy: string;
  };
  const opened = await openWith(iphone.key, copy.root_copy, contexts.device(ownerId, 'app-iphone'));
  expect(new TextDecoder().decode(opened)).toBe(secret);
  expect((await owner.json('/v1/keys/devices', iphone.body)).status).toBe(409);
  // Still only with the root's vouch.
  const forged = { ...(await appDevice('app-forged', 'Forged')).body, vouch: iphone.body.vouch };
  expect((await owner.json('/v1/keys/devices', forged)).status).toBe(422);

  // Or it asks a device of the person's, which approves it with the code.
  const ipad = await appDevice('app-ipad', 'iPad');
  const { kind, credential_id, name, public_key } = ipad.body;
  expect(
    (await owner.json('/v1/keys/join', { kind, credential_id, name, public_key })).status,
  ).toBe(201);
  const { join } = await keysOf(owner);
  expect(join).toMatchObject({ kind: 'app', credential_id: 'app-ipad' });
  expect((await owner.json('/v1/keys/devices', ipad.body)).status).toBe(201);
  expect((await keysOf(owner)).join).toBeNull();
});

test('a device is removed by its owner only', async () => {
  const before = await keysOf(owner);
  const id = before.devices[0]!.id;
  const stranger = new Browser(() => app);
  expect((await stranger.request(`/v1/keys/devices/${id}`, { method: 'DELETE' })).status).toBe(401);
  expect((await owner.request(`/v1/keys/devices/${id}`, { method: 'DELETE' })).status).toBe(204);
  expect((await owner.request(`/v1/keys/devices/${id}`, { method: 'DELETE' })).status).toBe(404);
  expect((await owner.request(`/v1/keys/devices/${id}/root`)).status).toBe(404);
});
