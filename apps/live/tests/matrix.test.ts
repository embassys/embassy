import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vite-plus/test';
import { agentCases } from '../src/cases.ts';
import { agentClients, clients, features, plannedCells, providers } from '../src/matrix.ts';
import { matrixTables } from '../src/report.ts';

const doc = await readFile(new URL('../../../docs/test-matrix.md', import.meta.url), 'utf8');

describe('the test matrix', () => {
  it('is described in docs/test-matrix.md', () => {
    const ids = [...features, ...providers, ...clients].map((entry) => entry.id);
    const missing = ids.filter((id) => !doc.includes(`\`${id}\``));
    expect(missing).toEqual([]);
  });

  it('gives every feature at least one automated client', () => {
    const automated = new Set(clients.filter((c) => c.mode === 'automated').map((c) => c.id));
    const manualOnly = features.filter((f) => !f.clients.some((c) => automated.has(c)));
    // Connecting Google needs a person at Google's consent screen.
    expect(manualOnly.map((f) => f.id)).toEqual(['connect-google']);
  });

  it('has one cell per provider, feature and client', () => {
    const cells = plannedCells();
    const perProvider = features.reduce((n, f) => n + f.clients.length, 0);
    expect(cells).toHaveLength(perProvider * providers.length);
    expect(cells.filter((c) => c.provider === 'vercel').every((c) => c.status === 'planned')).toBe(
      true,
    );
    const local = cells.filter((c) => c.provider === 'local' && c.client === 'chatgpt');
    expect(local.every((c) => c.status === 'skip')).toBe(true);
    const cloudflare = cells.filter((c) => c.provider === 'cloudflare' && c.client === 'chatgpt');
    expect(cloudflare.every((c) => c.status === 'manual')).toBe(true);
  });

  it('has agent cases only for features the agents exercise', () => {
    for (const testCase of agentCases(new Date(), 'https://embassy.example')) {
      const feature = features.find((f) => f.id === testCase.feature);
      for (const client of agentClients) expect(feature?.clients).toContain(client);
    }
  });

  it('reports a table per provider', () => {
    const table = matrixTables(
      plannedCells().filter((c) => c.provider === 'cloudflare'),
      features,
    );
    expect(table).toContain('### Cloudflare Workers + D1');
    expect(
      table.split('\n').filter((line) => line.startsWith('| ') && !/^\| (Feature|---) /.test(line))
        .length,
    ).toBe(features.reduce((n, f) => n + f.clients.length, 0));
  });
});
