// The admin page's Needs you: a secret the admin pasted warns a month before it expires (R18).
import type { AdminData } from '@embassys/contracts';
import { describe, expect, test } from 'vite-plus/test';
import { needs } from '../start/admin/overview.tsx';

const data = (on: string | null) =>
  ({
    people: [],
    updates: { state: 'current', latest: null, minimum: null, action: null },
    rotation: null,
    signIn: { oidc: null, available: false },
    centralName: null,
    listed: null,
    connectors: [
      {
        id: 'acme',
        displayName: 'Acme Mail',
        noun: 'app',
        saved: [],
        brokered: false,
        services: [],
        expires: on ? { what: 'client secret', on } : null,
      },
    ],
  }) as unknown as AdminData;

const today = new Date('2026-11-16T12:00:00Z');

describe('Needs you', () => {
  test('says nothing of a secret with no day, or more than a month away', () => {
    expect(needs(data(null), today)).toEqual([]);
    expect(needs(data('2026-12-17'), today)).toEqual([]);
  });

  test('warns a month before, and after it expired', () => {
    expect(needs(data('2026-12-16'), today)).toEqual([
      expect.objectContaining({
        title: 'Acme Mail’s client secret expires in 30 days',
        to: '/app/admin/acme',
        amber: true,
      }),
    ]);
    expect(needs(data('2026-11-10'), today)[0]).toMatchObject({
      title: 'Acme Mail’s client secret expired',
      line: 'Acme Mail stopped working for everyone on 2026-11-10 · add a new one and paste it',
    });
  });
});
