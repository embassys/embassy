/**
 * A held write's push (`review_waiting`, D59) goes to whoever confirms it. A
 * write on a person's own data that they do not check first (Allowed, or Auto
 * that approved it, D264) runs as soon as it is held, so it sends none, even
 * when the news that it was held is heard before it is sent; one they check
 * first (Ask each time), and someone else's write for the owner to confirm,
 * do.
 */
import { people } from '@embassys/people';
import { idOf, type Id } from '@embassys/storage';
import { schema } from '@embassys/storage-postgres';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { Notifier } from '../src/notifications.ts';

let harness: Awaited<ReturnType<typeof testStorage>>;
let notifier: Notifier;
const kai = idOf('user', crypto.randomUUID());
const noor = idOf('user', crypto.randomUUID());

beforeAll(async () => {
  harness = await testStorage();
  await harness.db.insert(schema.user).values([
    { id: kai, name: people.kai.name, email: people.kai.email },
    { id: noor, name: people.noor.name, email: people.noor.email },
  ]);
  notifier = new Notifier({
    storage: harness.storage,
    // Recorded only: with no push channel nothing is sent.
    channel: null,
    tenant: null,
    brandName: 'Embassy',
    nameOf: async (id) => (id === kai ? people.kai.name : people.noor.name),
    templateOf: (capability) => `${capability}@1`,
    kindOf: () => 'calendar',
    productsOf: async () => [],
    sessionMs: 86_400_000,
    mail: () => null,
    emailOf: async () => null,
    requestUrl: (id) => `https://embassy.example/requests/${id}`,
    log: { error: () => {}, warn: () => {} },
  });
});
afterAll(() => harness.close());

/**
 * A write by `holderId`'s agent to Kai's calendar, held under an approved
 * permission and not sent yet: the moment the news that it was held is heard.
 */
async function held(holderId: Id<'user'>, holderCheck: boolean): Promise<Id<'action'>> {
  const now = new Date();
  const { permission } = await harness.storage.system.permissions.request(
    {
      ownerId: kai,
      holderId,
      capability: 'calendar.write',
      terms: { scope: { from: null, to: null } },
      termsKey: crypto.randomUUID(),
      purpose: 'Book lunch',
      requestedBy: null,
      requestExpiresAt: new Date(now.getTime() + 86_400_000),
      askedUntil: null,
    },
    now,
  );
  await harness.storage.system.permissions.approve(
    permission.id,
    kai,
    { once: false, validUntil: null, connectionIds: [] },
    now,
  );
  const { action } = await harness.storage.system.actions.hold(
    {
      permissionId: permission.id,
      ownerId: kai,
      holderId,
      capability: 'calendar.write',
      key: crypto.randomUUID(),
      sealed: 'sealed',
      requestedBy: null,
      reviewExpiresAt: new Date(now.getTime() + 600_000),
      holderCheck,
    },
    now,
  );
  return action.id;
}

const reviewPushes = async (id: string) =>
  (await harness.storage.system.notifications.open(id)).filter((n) => n.kind === 'review_waiting');

test('a write on your own data that you do not check first sends no review push', async () => {
  const id = await held(kai, false);
  await notifier.execution(id);
  expect(await reviewPushes(id)).toEqual([]);
});

test('one you check first does, and so does someone else’s for the owner to confirm', async () => {
  const yours = await held(kai, true);
  await notifier.execution(yours);
  expect(await reviewPushes(yours)).toMatchObject([{ userId: kai }]);

  const theirs = await held(noor, false);
  await notifier.execution(theirs);
  expect(await reviewPushes(theirs)).toMatchObject([{ userId: kai }]);
});
