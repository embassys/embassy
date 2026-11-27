import { beforeAll, describe, expect, test } from 'vite-plus/test';
import type { Storage } from '../src/index.ts';
import { type Suite, type StorageHarness, NOW, account, OWNER, OTHER, nothing } from './harness.ts';

/** Connected accounts, the kinds of data on them, and connect attempts. */
export function connections(suite: Suite): void {
  let storage: Storage;
  let harness: StorageHarness;
  beforeAll(() => {
    ({ storage, harness } = suite);
  });

  describe('connections', () => {
    test('saves a connection and lists it', async () => {
      const saved = await storage.system.connections.save(account());
      const { accessToken, refreshToken, ...about } = account();
      expect(saved).toMatchObject({ ...about, status: 'active' });
      // Its tokens are read on their own, never with the row (D117).
      expect(saved).not.toHaveProperty('accessToken');
      expect(saved).not.toHaveProperty('refreshToken');
      expect(await storage.system.connections.secrets(saved.id)).toEqual({
        accessToken,
        refreshToken,
      });
      expect(await storage.system.connections.secrets(nothing('connection'))).toBeNull();
      expect(saved.id).toEqual(expect.any(String));
      expect(saved.createdAt).toBeInstanceOf(Date);
      expect(saved.expiresAt).toEqual(new Date('2026-10-17T13:00:00Z'));
      expect(await storage.system.connections.list(OWNER)).toEqual([saved]);
      expect(await storage.system.connections.list(OTHER)).toEqual([]);
      expect(await storage.system.connections.get(saved.id)).toEqual(saved);
      expect(await storage.system.connections.get(nothing('connection'))).toBeNull();
    });

    test('writes when it was made and last changed by the storage’s clock', async () => {
      const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
      harness.setNow(NOW);
      const saved = await storage.system.connections.save(account());
      expect(saved).toMatchObject({ createdAt: NOW, updatedAt: NOW });
      harness.setNow(at(60));
      await storage.system.connections.setStatus(saved.id, 'reconnect_required');
      expect(await storage.system.connections.get(saved.id)).toMatchObject({
        createdAt: NOW,
        updatedAt: at(60),
      });
      harness.setNow(at(120));
      await storage.system.connections.updateTokens(saved.id, {
        accessToken: 'again',
        expiresAt: null,
      });
      expect(await storage.system.connections.get(saved.id)).toMatchObject({ updatedAt: at(120) });
      harness.setNow(at(180));
      expect(await storage.system.connections.save(account())).toMatchObject({
        id: saved.id,
        createdAt: NOW,
        updatedAt: at(180),
      });
    });

    test('lists kinds added at the same time by connection, in the order they were made', async () => {
      const first = await storage.system.connections.save(
        account({ subject: 'g-2', label: 'b@x' }),
      );
      const second = await storage.system.connections.save(
        account({ subject: 'g-1', label: 'a@x' }),
      );
      await storage.system.connections.addProducts(second.id, ['email'], NOW);
      await storage.system.connections.addProducts(first.id, ['email', 'calendar'], NOW);
      expect(
        (await storage.system.connections.products(OWNER)).map((p) => [p.connectionId, p.kind]),
      ).toEqual([
        [first.id, 'calendar'],
        [first.id, 'email'],
        [second.id, 'email'],
      ]);
    });

    test('keeps the kinds of data on a connection, only for its owner', async () => {
      const saved = await storage.system.connections.save(account());
      const key = { ownerId: OWNER, connectionId: saved.id, kind: 'email' };
      await storage.system.connections.addProducts(saved.id, ['calendar', 'email'], NOW);
      expect(await storage.system.connections.products(OWNER)).toEqual([
        {
          connectionId: saved.id,
          kind: 'calendar',
          status: 'connected',
          visibleOnProfile: false,
          searchWindow: null,
          createdAt: NOW,
          disconnectedAt: null,
        },
        expect.objectContaining({ kind: 'email', status: 'connected' }),
      ]);
      expect(await storage.system.connections.products(OTHER)).toEqual([]);

      const later = new Date(NOW.getTime() + 1000);
      expect(
        await storage.system.connections.updateProduct(
          { ...key, ownerId: OTHER },
          { status: 'disconnected' },
          later,
        ),
      ).toBeNull();
      expect(
        await storage.system.connections.updateProduct(key, { status: 'disconnected' }, later),
      ).toMatchObject({ kind: 'email', status: 'disconnected', disconnectedAt: later });
      expect(
        await storage.system.connections.updateProduct(key, { visibleOnProfile: true }, later),
      ).toMatchObject({ status: 'disconnected', visibleOnProfile: true });
      expect(await storage.system.connections.updateProduct(key, {}, later)).toMatchObject({
        visibleOnProfile: true,
      });

      // The time its searches keep to (D249): kept as given, left as it is, and taken off.
      const window = { from: '-P6M', to: null };
      expect(
        await storage.system.connections.updateProduct(
          { ...key, ownerId: OTHER },
          { searchWindow: window },
          later,
        ),
      ).toBeNull();
      expect(
        await storage.system.connections.updateProduct(key, { searchWindow: window }, later),
      ).toMatchObject({ searchWindow: window, visibleOnProfile: true });
      expect(
        (await storage.system.connections.products(OWNER)).find((p) => p.kind === 'email'),
      ).toMatchObject({ searchWindow: window });
      expect(
        await storage.system.connections.updateProduct(key, { status: 'connected' }, later),
      ).toMatchObject({ searchWindow: window });
      expect(
        (await storage.system.connections.products(OWNER)).find((p) => p.kind === 'calendar'),
      ).toMatchObject({ searchWindow: null });
      const dates = { from: '2026-01-01', to: '2026-12-31' };
      expect(
        await storage.system.connections.updateProduct(key, { searchWindow: dates }, later),
      ).toMatchObject({ searchWindow: dates });
      expect(
        await storage.system.connections.updateProduct(key, { searchWindow: null }, later),
      ).toMatchObject({ searchWindow: null });
      await storage.system.connections.updateProduct(key, { searchWindow: window }, later);
      await storage.system.connections.updateProduct(key, { status: 'disconnected' }, later);

      // Connecting it again reconnects it and keeps when it was first connected, and its window.
      await storage.system.connections.addProducts(saved.id, ['email'], later);
      expect(
        (await storage.system.connections.products(OWNER)).find((p) => p.kind === 'email'),
      ).toMatchObject({
        status: 'connected',
        disconnectedAt: null,
        createdAt: NOW,
        searchWindow: window,
      });

      expect(await storage.system.connections.removeProduct({ ...key, ownerId: OTHER })).toBeNull();
      expect(await storage.system.connections.removeProduct(key)).toMatchObject({ kind: 'email' });
      expect(await storage.system.connections.removeProduct(key)).toBeNull();
      expect(
        await storage.system.connections.updateProduct(
          { ...key, connectionId: nothing('connection') },
          {},
          NOW,
        ),
      ).toBeNull();

      await storage.system.connections.remove(OWNER, saved.id);
      expect(await storage.system.connections.products(OWNER)).toEqual([]);
    });

    test('saving the same account again updates it and keeps its refresh token', async () => {
      const first = await storage.system.connections.save(account());
      await storage.system.connections.setStatus(first.id, 'reconnect_required');
      const second = await storage.system.connections.save(
        account({ label: 'renamed', accessToken: 'new-access', refreshToken: null, scopes: [] }),
      );
      expect(second.id).toBe(first.id);
      expect(second).toMatchObject({ label: 'renamed', scopes: [], status: 'active' });
      expect(await storage.system.connections.secrets(first.id)).toEqual({
        accessToken: 'new-access',
        refreshToken: 'sealed-refresh',
      });
      expect(await storage.system.connections.list(OWNER)).toHaveLength(1);
    });

    test('a new refresh token replaces the old one', async () => {
      await storage.system.connections.save(account());
      const saved = await storage.system.connections.save(account({ refreshToken: 'rotated' }));
      expect((await storage.system.connections.secrets(saved.id))?.refreshToken).toBe('rotated');
    });

    test('keeps accounts of different subjects, connectors and owners apart', async () => {
      await storage.system.connections.save(account());
      await storage.system.connections.save(account({ subject: 'g-2' }));
      await storage.system.connections.save(account({ connector: OTHER }));
      await storage.system.connections.save(account({ ownerId: OTHER }));
      expect(await storage.system.connections.list(OWNER)).toHaveLength(3);
      expect(await storage.system.connections.list(OTHER)).toHaveLength(1);
    });

    test('filters by status', async () => {
      const first = await storage.system.connections.save(account());
      await storage.system.connections.save(account({ subject: 'g-2' }));
      await storage.system.connections.setStatus(first.id, 'reconnect_required');
      const active = await storage.system.connections.list(OWNER, { status: 'active' });
      expect(active.map((c) => c.subject)).toEqual(['g-2']);
    });

    test('updates tokens, keeping the refresh token and scopes unless given', async () => {
      const saved = await storage.system.connections.save(account());
      const later = new Date('2026-10-17T14:00:00Z');
      await storage.system.connections.updateTokens(saved.id, {
        accessToken: 'a2',
        expiresAt: later,
      });
      let [row] = await storage.system.connections.list(OWNER);
      expect(row).toMatchObject({ expiresAt: later, scopes: ['openid', 'calendar'] });
      expect(await storage.system.connections.secrets(saved.id)).toEqual({
        accessToken: 'a2',
        refreshToken: 'sealed-refresh',
      });
      await storage.system.connections.updateTokens(saved.id, {
        accessToken: 'a3',
        expiresAt: null,
        refreshToken: 'r3',
        scopes: ['openid'],
      });
      [row] = await storage.system.connections.list(OWNER);
      expect(row).toMatchObject({ expiresAt: null, scopes: ['openid'] });
      expect(await storage.system.connections.secrets(saved.id)).toEqual({
        accessToken: 'a3',
        refreshToken: 'r3',
      });
    });

    test('writes tokens only over the access token it expects (D246)', async () => {
      const saved = await storage.system.connections.save(account());
      const { accessToken } = (await storage.system.connections.secrets(saved.id))!;
      const store = storage.system.connections;
      expect(
        await store.updateTokens(saved.id, { accessToken: 'b1', expiresAt: null }, { accessToken }),
      ).toBe(true);
      // A second write over the same old token finds the newer one and changes nothing.
      expect(
        await store.updateTokens(
          saved.id,
          { accessToken: 'b2', expiresAt: null, refreshToken: 'r-stale' },
          { accessToken },
        ),
      ).toBe(false);
      expect(await store.secrets(saved.id)).toEqual({
        accessToken: 'b1',
        refreshToken: 'sealed-refresh',
      });
      expect(
        await store.updateTokens(nothing('connection'), { accessToken: 'x', expiresAt: null }),
      ).toBe(false);
    });

    test('leases a connection’s refresh to one holder at a time (D246)', async () => {
      const saved = await storage.system.connections.save(account());
      const store = storage.system.connections;
      const until = new Date(NOW.getTime() + 30_000);
      expect(await store.leaseRefresh(saved.id, 'one', until, NOW)).toBe(true);
      // The holder may take it again; anyone else waits until it ends or runs out.
      expect(await store.leaseRefresh(saved.id, 'one', until, NOW)).toBe(true);
      expect(await store.leaseRefresh(saved.id, 'two', until, NOW)).toBe(false);
      await store.releaseRefresh(saved.id, 'two');
      expect(await store.leaseRefresh(saved.id, 'two', until, NOW)).toBe(false);
      const later = new Date(until.getTime() + 1);
      expect(
        await store.leaseRefresh(saved.id, 'two', new Date(later.getTime() + 30_000), later),
      ).toBe(true);
      // The first holder's release no longer ends the second one's lease.
      await store.releaseRefresh(saved.id, 'one');
      expect(await store.leaseRefresh(saved.id, 'three', until, later)).toBe(false);
      await store.releaseRefresh(saved.id, 'two');
      expect(await store.leaseRefresh(saved.id, 'three', until, NOW)).toBe(true);
      expect(await store.leaseRefresh(nothing('connection'), 'one', until, NOW)).toBe(false);
    });

    test('removes only the owner’s own connection', async () => {
      const saved = await storage.system.connections.save(account());
      expect(await storage.system.connections.remove(OTHER, saved.id)).toBeNull();
      expect((await storage.system.connections.remove(OWNER, saved.id))?.id).toBe(saved.id);
      expect(await storage.system.connections.remove(OWNER, saved.id)).toBeNull();
      expect(await storage.system.connections.list(OWNER)).toEqual([]);
    });

    test('deleting the owner deletes their connections', async () => {
      await storage.system.connections.save(account());
      await harness.deleteUser(OWNER);
      expect(await storage.system.connections.list(OWNER)).toEqual([]);
    });
  });

  describe('connection attempts', () => {
    const attempt = {
      state: 'state-1',
      ownerId: OWNER,
      connector: 'google',
      codeVerifier: 'verifier',
      kind: 'email',
      returnTo: 'https://t.example/app/connections/callback',
      expiresAt: new Date(NOW.getTime() + 600_000),
    };

    test('can be taken once, by the same owner and connector', async () => {
      await storage.system.connections.addAttempt(attempt, NOW);
      const key = { state: 'state-1', ownerId: OWNER, connector: 'google' };
      expect(await storage.system.connections.takeAttempt({ ...key, ownerId: OTHER })).toBeNull();
      expect(await storage.system.connections.takeAttempt({ ...key, connector: OTHER })).toBeNull();
      expect(await storage.system.connections.takeAttempt(key)).toEqual(attempt);
      expect(await storage.system.connections.takeAttempt(key)).toBeNull();
    });

    test('adding one deletes those already expired', async () => {
      await storage.system.connections.addAttempt({ ...attempt, expiresAt: NOW }, NOW);
      const later = new Date(NOW.getTime() + 1);
      await storage.system.connections.addAttempt({ ...attempt, state: 'state-2' }, later);
      expect(
        await storage.system.connections.takeAttempt({
          state: 'state-1',
          ownerId: OWNER,
          connector: 'google',
        }),
      ).toBeNull();
    });
  });
}
