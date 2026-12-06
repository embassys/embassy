import { describe, expect, it } from 'vite-plus/test';
import {
  compareWireParity,
  empty,
  formatParityReport,
  json,
  originalHost,
  recordWireFetch,
  routeToMocks,
  shapeOf,
  startMockServer,
  type MockProvider,
} from '../src/index.ts';

function sampleProvider(): MockProvider {
  let count = 0;
  return {
    id: 'sample',
    hosts: ['api.sample.example'],
    classify(method, url) {
      if (url.pathname === '/v1/items') return `${method} /v1/items`;
      if (url.pathname === '/v1/send') return `${method} /v1/send`;
      return null;
    },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/items' && request.method === 'GET') {
        count += 1;
        return json({ items: [{ id: '1', count }], host: originalHost(request) });
      }
      if (url.pathname === '/v1/send' && request.method === 'POST') {
        return empty(202);
      }
      return json({ error: 'not_found' }, 404);
    },
    reset() {
      count = 0;
    },
  };
}

describe('@embassys/mock-provider', () => {
  it('mounts a MockProvider on localhost, routes real hostnames, and resets state', async () => {
    const running = await startMockServer(sampleProvider());
    try {
      const res1 = await running.fetch('https://api.sample.example/v1/items');
      expect(res1.status).toBe(200);
      expect(await res1.json()).toEqual({
        items: [{ id: '1', count: 1 }],
        host: 'api.sample.example',
      });
      expect(running.requests).toHaveLength(1);
      expect(running.requests[0]).toMatchObject({
        method: 'GET',
        host: 'api.sample.example',
        path: '/v1/items',
        status: 200,
        endpoint: 'GET /v1/items',
      });

      running.reset();
      expect(running.requests).toHaveLength(0);
      const res2 = await running.fetch('https://api.sample.example/v1/items');
      expect(await res2.json()).toEqual({
        items: [{ id: '1', count: 1 }],
        host: 'api.sample.example',
      });
    } finally {
      await running.close();
    }
  });

  it('routes multiple mocks and fails loudly in strict mode for unknown hosts', async () => {
    const running = await startMockServer(sampleProvider());
    try {
      const router = routeToMocks([running], { strict: true });
      const ok = await router.fetch('https://api.sample.example/v1/send', { method: 'POST' });
      expect(ok.status).toBe(202);
      await expect(router.fetch('https://unknown.example/foo')).rejects.toThrow(
        /No mock server registered for host "unknown.example"/,
      );
    } finally {
      await running.close();
    }
  });

  it('extracts PII-free shapes without retaining any payload values', () => {
    const shape = shapeOf({
      secret: 'super-sensitive-value',
      count: 42,
      items: [
        { id: 'abc', nested: { ok: true } },
        { id: 'def', extra: null },
      ],
    });
    const serialized = JSON.stringify(shape);
    expect(serialized).not.toContain('super-sensitive-value');
    expect(serialized).not.toContain('42');
    expect(serialized).not.toContain('abc');
  });

  it('passes parity when live and mock wire exchanges match', async () => {
    const provider = sampleProvider();
    const running = await startMockServer(provider);
    try {
      const liveRec = recordWireFetch(running.fetch, provider.classify.bind(provider));
      const mockRec = recordWireFetch(running.fetch, provider.classify.bind(provider));

      await liveRec.fetch('https://api.sample.example/v1/items');
      await liveRec.fetch('https://api.sample.example/v1/send', { method: 'POST' });
      await mockRec.fetch('https://api.sample.example/v1/items');
      await mockRec.fetch('https://api.sample.example/v1/send', { method: 'POST' });

      const report = compareWireParity({
        provider: 'sample',
        live: liveRec.exchanges,
        mock: mockRec.exchanges,
      });
      expect(report.passed).toBe(true);
      expect(report.errors).toEqual([]);
      expect(formatParityReport(report)).toContain('mock parity: PASS');
    } finally {
      await running.close();
    }
  });

  it('detects status, type, missing-envelope and unmocked-endpoint drift', () => {
    const report = compareWireParity({
      provider: 'sample',
      live: [
        {
          endpoint: 'GET /v1/items',
          method: 'GET',
          status: 200,
          contentType: 'application/json',
          isEmpty: false,
          bodyShape: shapeOf({ items: [{ id: 'a', count: 1 }] }),
        },
        {
          endpoint: 'POST /v1/send',
          method: 'POST',
          status: 202,
          contentType: null,
          isEmpty: true,
          bodyShape: null,
        },
        {
          endpoint: 'GET /v1/new-endpoint',
          method: 'GET',
          status: 200,
          contentType: 'application/json',
          isEmpty: false,
          bodyShape: shapeOf({ ok: true }),
        },
      ],
      mock: [
        {
          endpoint: 'GET /v1/items',
          method: 'GET',
          status: 200,
          contentType: 'application/json',
          isEmpty: false,
          // Type drift: count is string instead of number!
          bodyShape: shapeOf({ items: [{ id: 'a', count: '1' }] }),
        },
        {
          endpoint: 'POST /v1/send',
          method: 'POST',
          // Status drift: 200 with JSON instead of 202 empty!
          status: 200,
          contentType: 'application/json',
          isEmpty: false,
          bodyShape: shapeOf({ ok: true }),
        },
      ],
    });
    expect(report.passed).toBe(false);
    const messages = report.errors.map((e) => e.message).join('\n');
    expect(messages).toContain('wire type mismatch at "items[].count"');
    expect(messages).toContain('status mismatch');
    expect(messages).toContain('JSON body mismatch');
    expect(messages).toContain('live called "GET /v1/new-endpoint"');
  });
});
