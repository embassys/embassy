import type { AdminData } from '@embassys/contracts';
import { describe, expect, test } from 'vite-plus/test';
import { summary } from '../start/admin/updates.tsx';

const updates = (state: AdminData['updates']['state'], latest: string | null = null) => ({
  running: '0.70.1',
  latest,
  minimum: null,
  state,
  action: null,
});

describe('the Updates section', () => {
  test('an unlisted server is told to list itself to hear of releases, not that central said nothing', () => {
    const text = summary({
      updates: updates('unknown'),
      federation: null,
      centralName: 'Embassys',
    });
    expect(text).toBe(
      'This server runs 0.70.1. List it on Embassys above to hear when a new release is out.',
    );
    expect(summary({ updates: updates('unknown'), federation: null, centralName: null })).toBe(
      'This server runs 0.70.1.',
    );
  });

  test('a listed server says what its central said', () => {
    expect(
      summary({ updates: updates('unknown'), federation: 'maple-house', centralName: 'Embassys' }),
    ).toBe('This server runs 0.70.1. Embassys didn’t say what the latest release is.');
    expect(
      summary({
        updates: updates('current', '0.70.1'),
        federation: 'maple-house',
        centralName: 'Embassys',
      }),
    ).toBe('This server runs 0.70.1, the latest release.');
  });
});
