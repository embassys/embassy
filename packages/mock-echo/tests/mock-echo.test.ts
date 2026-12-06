import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import type { RunningMockServer } from '@embassys/mock-provider';
import { startMockEcho } from '../src/index.ts';

let server: RunningMockServer;

beforeAll(async () => {
  server = await startMockEcho();
});

afterAll(async () => {
  await server.close();
});

describe('@embassys/mock-echo', () => {
  it('echoes query args and headers matching Postman Echo wire shape', async () => {
    const res = await server.fetch('https://postman-echo.com/get?name=embassy&who=kai', {
      headers: { 'x-api-key': 'secret-123' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      args: Record<string, string>;
      headers: Record<string, string>;
      url: string;
    };
    expect(body.args).toEqual({ name: 'embassy', who: 'kai' });
    expect(body.headers['x-api-key']).toBe('secret-123');
    expect(body.url).toBe('https://postman-echo.com/get?name=embassy&who=kai');
  });
});
