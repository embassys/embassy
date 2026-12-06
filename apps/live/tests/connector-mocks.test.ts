/**
 * Enforces the repository requirement that every external HTTP connector
 * (existing or newly added) ships:
 *
 * 1. Its own standalone mock server package at `packages/mock-<id>`
 *    (`@embassys/mock-<id>`) with a `serve` script to bring it up directly.
 * 2. A live-vs-mock wire parity verifier registered in `MOCK_PARITY_VERIFIERS`
 *    (`apps/live/src/parity.ts`) so every live run checks the mock for drift.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MockProvider } from '@embassys/mock-provider';
import { defaultConnectors } from '@embassys/server';
import { describe, expect, it } from 'vite-plus/test';
import { MOCK_PARITY_VERIFIERS } from '../src/parity.ts';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const PACKAGES = join(REPO, 'packages');
/** Connector packages that do not talk to a fixed external HTTP provider. */
const NON_HTTP_CONNECTOR_PACKAGES = new Set([
  'connector-sdk',
  'connector-manifest',
  'connector-device',
]);

async function externalConnectorIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const plugin of defaultConnectors()) {
    if (plugin.connector.auth.type !== 'device') {
      ids.add(plugin.connector.id);
    }
  }
  for (const entry of await readdir(PACKAGES)) {
    if (!entry.startsWith('connector-') || NON_HTTP_CONNECTOR_PACKAGES.has(entry)) continue;
    ids.add(entry.slice('connector-'.length));
  }
  return [...ids].sort();
}

describe('connector mock server requirement', () => {
  it('requires every external HTTP connector to have a standalone packages/mock-<id> server and live parity verifier', async () => {
    const ids = await externalConnectorIds();
    expect(ids.length).toBeGreaterThan(0);

    for (const id of ids) {
      const mockDir = join(PACKAGES, `mock-${id}`);
      const manifestPath = join(mockDir, 'package.json');
      expect(
        existsSync(manifestPath),
        `Connector "${id}" is missing its mock server package at packages/mock-${id}/package.json`,
      ).toBe(true);

      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
      };
      expect(manifest.name).toBe(`@embassys/mock-${id}`);
      expect(
        typeof manifest.scripts?.serve,
        `packages/mock-${id}/package.json must define a "serve" script so the mock server can be started standalone`,
      ).toBe('string');

      const mod = (await import(`@embassys/mock-${id}`)) as Record<string, unknown>;
      const factoryName = Object.keys(mod).find(
        (key) => key.startsWith('createMock') && typeof mod[key] === 'function',
      );
      expect(
        factoryName,
        `@embassys/mock-${id} must export a createMock* factory returning a MockProvider`,
      ).toBeTruthy();

      const provider = (mod[factoryName!] as () => MockProvider)();
      expect(provider.id).toBe(id);
      expect(provider.hosts.length).toBeGreaterThan(0);
      expect(typeof provider.fetch).toBe('function');
      expect(typeof provider.reset).toBe('function');
      expect(typeof provider.classify).toBe('function');

      expect(
        id in MOCK_PARITY_VERIFIERS,
        `Connector "${id}" must register a live-vs-mock parity verifier in MOCK_PARITY_VERIFIERS (apps/live/src/parity.ts)`,
      ).toBe(true);
    }
  });
});
