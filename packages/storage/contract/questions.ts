import { beforeAll, describe, expect, test } from 'vite-plus/test';
import { idOf, questionStatus, type NewQuestion, type Storage } from '../src/index.ts';
import { type Suite, NOW, OTHER, OWNER, nothing } from './harness.ts';

/** Questions agents ask other people's agents, and their answers (D259). */
export function questions(suite: Suite): void {
  let storage: Storage;
  beforeAll(() => {
    ({ storage } = suite);
  });

  describe('questions', () => {
    const MINUTE = 60_000;
    const DAY = 24 * 60 * MINUTE;
    const question = (over: Partial<NewQuestion> = {}): NewQuestion => ({
      id: idOf('question', crypto.randomUUID()),
      askerId: OTHER,
      askerClientId: 'asker-client',
      ownerId: OWNER,
      agent: 'ChatGPT',
      question: 'sealed-question',
      digest: 'digest-1',
      recipients: ['agent-1', 'agent-2'],
      expiresAt: new Date(NOW.getTime() + DAY),
      ...over,
    });

    test('added waiting, found again by its digest until it ends, and listed for either side', async () => {
      const store = storage.system.questions;
      const one = await store.add(question(), NOW);
      expect(one).toMatchObject({
        status: 'pending',
        recipients: ['agent-1', 'agent-2'],
        decidedAt: null,
        answeredAt: null,
        createdAt: NOW,
      });
      expect(await store.get(one.id)).toEqual(one);
      expect(await store.get(nothing('question'))).toBeNull();
      expect(await store.open(OTHER, 'digest-1', NOW)).toEqual(one);
      expect(await store.open(OTHER, 'digest-2', NOW)).toBeNull();
      expect(await store.open(OWNER, 'digest-1', NOW)).toBeNull();
      expect(await store.pendingCount(OTHER, OWNER, NOW)).toBe(1);

      const later = await store.add(
        question({ digest: 'digest-2', expiresAt: new Date(NOW.getTime() + 2 * DAY) }),
        new Date(NOW.getTime() + MINUTE),
      );
      const own = await store.add(
        question({
          askerId: OWNER,
          digest: 'digest-3',
          recipients: ['agent-1'],
          expiresAt: new Date(NOW.getTime() + DAY + MINUTE),
        }),
        NOW,
      );
      const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
      // Waiting ones soonest to lapse first; the rest newest first.
      expect(
        ids(await store.list({ role: 'owner', userId: OWNER, status: 'pending', limit: 10 }, NOW)),
      ).toEqual([one.id, own.id, later.id]);
      expect(ids(await store.list({ role: 'asker', userId: OTHER, limit: 10 }, NOW))).toEqual([
        later.id,
        one.id,
      ]);
      expect(ids(await store.list({ role: 'asker', userId: OWNER, limit: 10 }, NOW))).toEqual([
        own.id,
      ]);
      expect(await store.list({ role: 'owner', userId: OTHER, limit: 10 }, NOW)).toEqual([]);

      // Past its time it has lapsed: not open, not waiting, listed as expired.
      const lapsed = new Date(NOW.getTime() + DAY);
      expect(questionStatus(one, lapsed)).toBe('expired');
      expect(questionStatus(one, NOW)).toBe('pending');
      expect(await store.open(OTHER, 'digest-1', lapsed)).toBeNull();
      expect(await store.pendingCount(OTHER, OWNER, lapsed)).toBe(1);
      expect(
        ids(
          await store.list({ role: 'owner', userId: OWNER, status: 'expired', limit: 10 }, lapsed),
        ),
      ).toEqual([one.id]);
    });

    test('only its owner decides it, once, while it waits', async () => {
      const store = storage.system.questions;
      const one = await store.add(question(), NOW);
      const until = new Date(NOW.getTime() + 2 * DAY);
      expect(await store.decide(one.id, OTHER, 'sent', NOW, until)).toBeNull();
      const sent = await store.decide(one.id, OWNER, 'sent', NOW, until);
      expect(sent).toMatchObject({ status: 'sent', decidedAt: NOW, expiresAt: until });
      expect(await store.decide(one.id, OWNER, 'denied', NOW)).toBeNull();
      expect(await store.pendingCount(OTHER, OWNER, NOW)).toBe(0);
      // Sent, it is still open, so the same question asked again finds it.
      expect(await store.open(OTHER, 'digest-1', NOW)).toMatchObject({ id: one.id });

      const denied = await store.add(question({ digest: 'digest-2' }), NOW);
      expect(await store.decide(denied.id, OWNER, 'denied', NOW)).toMatchObject({
        status: 'denied',
        expiresAt: denied.expiresAt,
      });
      expect(await store.open(OTHER, 'digest-2', NOW)).toBeNull();

      const lapsed = await store.add(question({ digest: 'digest-3', expiresAt: NOW }), NOW);
      expect(await store.decide(lapsed.id, OWNER, 'sent', NOW, until)).toBeNull();
    });

    test('each recipient answers once while it is sent; the first answer marks it answered', async () => {
      const store = storage.system.questions;
      const one = await store.add(question(), NOW);
      // Not before it is sent.
      expect(await store.answer(one.id, OWNER, 'agent-1', 'sealed-a', NOW)).toBeNull();
      await store.decide(one.id, OWNER, 'sent', NOW, new Date(NOW.getTime() + DAY));
      expect(await store.waitingFor(OWNER, ['agent-1'], NOW, 10)).toMatchObject([{ id: one.id }]);
      expect(await store.waitingFor(OWNER, ['agent-3'], NOW, 10)).toEqual([]);
      expect(await store.waitingFor(OTHER, ['agent-1'], NOW, 10)).toEqual([]);
      // Only its recipients, of its owner.
      expect(await store.answer(one.id, OWNER, 'agent-3', 'sealed-x', NOW)).toBeNull();
      expect(await store.answer(one.id, OTHER, 'agent-1', 'sealed-x', NOW)).toBeNull();

      const at = new Date(NOW.getTime() + MINUTE);
      const answered = await store.answer(one.id, OWNER, 'agent-1', 'sealed-a', at);
      expect(answered).toMatchObject({ status: 'answered', answeredAt: at });
      expect(await store.answer(one.id, OWNER, 'agent-1', 'sealed-again', at)).toBeNull();
      expect(await store.waitingFor(OWNER, ['agent-1'], at, 10)).toEqual([]);
      expect(await store.waitingFor(OWNER, ['agent-1', 'agent-2'], at, 10)).toMatchObject([
        { id: one.id },
      ]);

      const second = new Date(NOW.getTime() + 2 * MINUTE);
      expect(await store.answer(one.id, OWNER, 'agent-2', 'sealed-b', second)).toMatchObject({
        status: 'answered',
        answeredAt: at,
      });
      expect(await store.answers(one.id)).toEqual([
        { questionId: one.id, clientId: 'agent-1', answer: 'sealed-a', answeredAt: at },
        { questionId: one.id, clientId: 'agent-2', answer: 'sealed-b', answeredAt: second },
      ]);
      expect(await store.answers(nothing('question'))).toEqual([]);
      // Answered, it is open until its time, then lapses for new answers.
      expect(await store.open(OTHER, 'digest-1', second)).toMatchObject({ id: one.id });
      const late = await store.add(question({ digest: 'digest-2' }), NOW);
      await store.decide(late.id, OWNER, 'sent', NOW, new Date(NOW.getTime() + MINUTE));
      expect(
        await store.answer(late.id, OWNER, 'agent-1', 'sealed-c', new Date(NOW.getTime() + MINUTE)),
      ).toBeNull();
    });

    test('swept a week after it lapsed or was refused, with its answers', async () => {
      const store = storage.system.questions;
      const kept = await store.add(question(), NOW);
      const refused = await store.add(question({ digest: 'digest-2' }), NOW);
      await store.decide(refused.id, OWNER, 'denied', NOW);
      const sent = await store.add(question({ digest: 'digest-3' }), NOW);
      await store.decide(sent.id, OWNER, 'sent', NOW, new Date(NOW.getTime() + DAY));
      await store.answer(sent.id, OWNER, 'agent-1', 'sealed-a', NOW);

      const week = new Date(NOW.getTime() + 7 * DAY + MINUTE);
      expect((await storage.system.cleanup.sweep(NOW, 10)).questions).toBe(0);
      expect((await storage.system.cleanup.sweep(week, 10)).questions).toBe(1);
      expect(await store.get(refused.id)).toBeNull();
      expect(await store.get(kept.id)).not.toBeNull();
      const later = new Date(NOW.getTime() + 8 * DAY + MINUTE);
      expect((await storage.system.cleanup.sweep(later, 10)).questions).toBe(2);
      expect(await store.answers(sent.id)).toEqual([]);
    });
  });
}
