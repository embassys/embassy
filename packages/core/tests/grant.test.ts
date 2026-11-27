import { ConnectorRegistry } from '@embassys/connector-sdk';
import { idOf } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { Access, isAuthorized, ownerGrant, type Authorized, type Grant } from '../src/index.ts';
import { permissionRow, underPermission } from './grants.ts';

const access = new Access({
  log: { record: async () => {} } as never,
  registry: new ConnectorRegistry(),
  connections: {} as never,
  fetch: () => Promise.reject(new Error('no network in this test')),
});
const call = { actor: 'c', capability: 'test.items', input: {} };

describe('grants', () => {
  test('only the deciding code makes one: a plain object does not type-check', () => {
    const forged = { kind: 'owner', ownerId: idOf('user', 'someone-else') } as const;
    const permission = permissionRow({
      id: idOf('permission', 'p-1'),
      holderId: idOf('user', 'holder'),
    });
    // Never called: these lines are what the type check reads.
    const typeChecks = () => {
      // @ts-expect-error a raw object is not an Authorized grant
      void access.run(forged, call);
      // @ts-expect-error nor is a permission grant spelled out by hand
      void access.attempt({ kind: 'permission', permission, accounts: [] }, call);
      // @ts-expect-error nor a share link's
      void access.accounts({ kind: 'share_link', link: {} as never, reader: null }, call);
      const plain: Grant = forged;
      // @ts-expect-error a Grant is not Authorized until it is minted
      const authorized: Authorized = plain;
      void authorized;
      // The call says nothing about whose accounts or which.
      // @ts-expect-error ownerId is the grant's
      void access.run(ownerGrant({ userId: idOf('user', 'u') }), { ...call, ownerId: 'u' });
      // @ts-expect-error connectionIds are the grant's
      void access.run(ownerGrant({ userId: idOf('user', 'u') }), { ...call, connectionIds: [] });
      // @ts-expect-error terms are the grant's
      void access.run(ownerGrant({ userId: idOf('user', 'u') }), { ...call, terms: {} });
    };
    expect(typeChecks).toBeTypeOf('function');
  });

  test('a forged object is refused at run time too', async () => {
    const forged = {
      kind: 'owner',
      ownerId: idOf('user', 'someone-else'),
    } as unknown as Authorized;
    expect(isAuthorized(forged)).toBe(false);
    await expect(access.run(forged, call)).rejects.toThrow('authorized grant');
    await expect(access.accounts(forged, call)).rejects.toThrow('authorized grant');
    // A copy of a minted grant is not minted.
    const copied = { ...ownerGrant({ userId: idOf('user', 'u') }) };
    expect(isAuthorized(copied)).toBe(false);
  });

  test('a minted grant cannot be changed afterwards', () => {
    const grant = underPermission(
      permissionRow({ id: idOf('permission', 'p-1'), connectionIds: [idOf('connection', 'c-1')] }),
    );
    expect(isAuthorized(grant)).toBe(true);
    expect(() => {
      (grant as { accounts: readonly string[] }).accounts = ['c-1', 'c-2'];
    }).toThrow();
  });

  test("an owner grant is for the signed-in person's own data only", () => {
    expect(ownerGrant({ userId: idOf('user', 'u') })).toMatchObject({
      kind: 'owner',
      ownerId: idOf('user', 'u'),
    });
    expect(ownerGrant({ userId: idOf('user', 'u') }, idOf('user', 'u')).ownerId).toBe('u');
    expect(() => ownerGrant({ userId: idOf('user', 'u') }, idOf('user', 'someone-else'))).toThrow();
  });
});
