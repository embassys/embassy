/**
 * The time an account's searches keep to (D249): every read keeps to it,
 * and a read naming its own time outside it runs as asked only under a
 * permission its owner approved by hand for that time.
 */
import type { Id, Permission, ProductWindow } from '@embassys/storage';
import { idOf } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { OWN_APPROVAL_NOTE, type RunResult } from '../../src/index.ts';
import { call, connect, connections, notified, permissions, storage } from './harness.ts';

const OWNER = idOf('user', 'owner');
const mine = { caller: { userId: OWNER, clientId: 'c' }, target: undefined };
/** The test clock is 2026-10-17: the last 30 days start on 2026-09-17. */
const MONTH: ProductWindow = { from: '-P30D', to: null };
const KEPT = ' within 2026-09-17..*';

async function connectWithWindow(window = MONTH): Promise<Id<'connection'>> {
  const done = await connect('owner', 'acct-1');
  const id = done.id as Id<'connection'>;
  expect(await connections.setWindow(OWNER, id, 'calendar', window)).toMatchObject({
    searchWindow: window,
  });
  return id;
}

const ids = (outcome: unknown) =>
  ((outcome as { result: RunResult }).result.output as { items: { id: string }[] }).items.map(
    (i) => i.id,
  );

describe('a search window', () => {
  test('keeps your own assistant’s read to it, and says so', async () => {
    const id = await connectWithWindow();
    const outcome = await permissions.call(
      call({ ...mine, capability: 'test.search', input: { query: 'report' } }),
    );
    expect(outcome).toMatchObject({ status: 'succeeded' });
    expect(ids(outcome)).toEqual([`acct-1:report${KEPT}`]);
    expect((outcome as { result: RunResult }).result.windows).toEqual([
      expect.objectContaining({ id, from: '2026-09-17', to: null }),
    ]);
    // A time it names inside the window runs at once, still kept to it.
    const inside = await permissions.call(
      call({
        ...mine,
        capability: 'test.search',
        input: { query: 'report AND date:[2026-10-01 TO *]' },
      }),
    );
    expect(ids(inside)).toEqual([`acct-1:report AND date:[2026-10-01 TO *]${KEPT}`]);
  });

  test('a time of its own outside it waits for you, and runs as asked once you approve it', async () => {
    await connectWithWindow();
    const outside = { query: 'report AND date:[2026-01-01 TO 2026-02-01]' };
    const asked = await permissions.call(
      call({ ...mine, capability: 'test.search', input: outside }),
    );
    expect(asked).toMatchObject({ status: 'waiting', created: true, outsideWindow: true });
    const request = (asked as { request: Permission }).request;
    expect(request.status).toBe('pending');
    // Asking again joins it; it is never approved for you automatically.
    expect(
      await permissions.call(call({ ...mine, capability: 'test.search', input: outside })),
    ).toMatchObject({ status: 'waiting', request: { id: request.id }, outsideWindow: true });
    const approved = await permissions.approve(OWNER, request.id);
    expect(approved.decisionNote).not.toBe(OWN_APPROVAL_NOTE);
    const ran = await permissions.call(
      call({ ...mine, capability: 'test.search', input: outside }),
    );
    expect(ids(ran)).toEqual([`acct-1:${outside.query}`]);
    expect((ran as { result: RunResult }).result.windows).toBeUndefined();
    // A narrower search of that time runs under it too.
    const narrower = 'reports AND date:[2026-01-05 TO 2026-01-20]';
    expect(
      ids(
        await permissions.call(
          call({ ...mine, capability: 'test.search', input: { query: narrower } }),
        ),
      ),
    ).toEqual([`acct-1:${narrower}`]);
  });

  test('an automatic approval of your own never carries a read outside it', async () => {
    await connectWithWindow();
    // Approved at once: a time inside the window.
    const inside = { query: 'report AND date:[2026-10-01 TO 2026-10-10]' };
    expect(
      await permissions.call(call({ ...mine, capability: 'test.search', input: inside })),
    ).toMatchObject({ status: 'succeeded', permission: { decisionNote: OWN_APPROVAL_NOTE } });
    // The window moves later; the same time is now outside it and asks.
    await connections.setWindow(
      OWNER,
      (await storage.system.connections.list(OWNER))[0]!.id,
      'calendar',
      { from: '2026-10-05', to: null },
    );
    expect(
      await permissions.call(call({ ...mine, capability: 'test.search', input: inside })),
    ).toMatchObject({ status: 'waiting', outsideWindow: true });
  });

  test('a calendar range left out keeps to it; from before it asks', async () => {
    await connectWithWindow({ from: '-P30D', to: 'P7D' });
    const open = await permissions.call(call({ ...mine, input: {} }));
    expect(ids(open)[0]).toContain(' within 2026-09-17..2026-10-24');
    expect(
      await permissions.call(call({ ...mine, input: { from: '2026-08-01T00:00:00.000Z' } })),
    ).toMatchObject({ status: 'waiting', outsideWindow: true });
    expect(
      await permissions.call(call({ ...mine, input: { to: '2026-11-30T00:00:00.000Z' } })),
    ).toMatchObject({ status: 'waiting', outsideWindow: true });
  });

  test('someone else’s permission keeps to it, and a narrower search outside it asks the owner', async () => {
    const id = await connectWithWindow();
    const first = await permissions.call(
      call({ capability: 'test.search', input: { query: 'rep' } }),
    );
    expect(first).toMatchObject({ status: 'waiting' });
    const request = (first as { request: Permission }).request;
    await permissions.approve(OWNER, request.id, { connectionIds: [id] });
    // Covered and kept to the window.
    const report = await permissions.call(
      call({ capability: 'test.search', input: { query: 'report' } }),
    );
    expect(ids(report)).toEqual([`acct-1:report${KEPT}`]);
    // Narrower, but naming a time outside the window: a new request, which the owner is told of.
    const told = notified.length;
    const older = { query: 'report AND date:[2026-01-01 TO 2026-03-01]' };
    const asked = await permissions.call(call({ capability: 'test.search', input: older }));
    expect(asked).toMatchObject({ status: 'waiting', created: true, outsideWindow: true });
    expect(notified.length).toBe(told + 1);
    const again = (asked as { request: Permission }).request;
    expect(again.id).not.toBe(request.id);
    await permissions.approve(OWNER, again.id, { connectionIds: [id] });
    expect(ids(await permissions.call(call({ capability: 'test.search', input: older })))).toEqual([
      `acct-1:${older.query}`,
    ]);
  });

  test('without a window, a time of its own is not outside anything', async () => {
    await connect('owner', 'acct-1');
    const old = { query: 'report AND date:[2020-01-01 TO 2020-02-01]' };
    expect(
      ids(await permissions.call(call({ ...mine, capability: 'test.search', input: old }))),
    ).toEqual([`acct-1:${old.query}`]);
  });
});
