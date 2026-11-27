import { describe, expect, test } from 'vite-plus/test';
import { connectorHttp, type Fetch } from '../src/index.ts';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** A fake provider answering each call in turn. */
function answers(...replies: (Response | Error | ((init?: RequestInit) => Promise<Response>))[]) {
  const calls: RequestInit[] = [];
  const fetch = async (_url: Request | string | URL, init?: RequestInit) => {
    calls.push(init ?? {});
    const reply = replies[Math.min(calls.length, replies.length) - 1]!;
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(init) : reply.clone();
  };
  return { fetch, calls };
}

const URL_ = 'https://api.example/x';

const client = (fetch: Fetch) => connectorHttp({ fetch });

describe('provider calls', () => {
  test('a read is tried once more when the provider fails or cannot be reached', async () => {
    const failing = answers(json({}, 503), json({ ok: 1 }));
    expect(await client(failing.fetch).json(URL_)).toEqual({ ok: 1 });
    expect(failing.calls).toHaveLength(2);
    const unreachable = answers(new TypeError('network'), json({ ok: 2 }));
    expect(await client(unreachable.fetch).json(URL_)).toEqual({ ok: 2 });
    const down = answers(json({}, 500));
    await expect(client(down.fetch).json(URL_)).rejects.toMatchObject({
      reason: 'temporarily_unavailable',
    });
    expect(down.calls).toHaveLength(2);
  });

  test('a write is never tried again', async () => {
    const down = answers(json({}, 502), json({ ok: 1 }));
    await expect(
      client(down.fetch).json(URL_, { method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({ reason: 'temporarily_unavailable' });
    expect(down.calls).toHaveLength(1);
  });

  test('a 429 is reported with how long to wait, not retried', async () => {
    for (const [header, wait] of [
      ['7', 7],
      ['0', 1],
      ['99999', 3600],
      ['Wed, 21 Oct 2026 07:28:00 GMT', 60],
    ] as const) {
      const limited = answers(json({}, 429, { 'retry-after': header }));
      await expect(client(limited.fetch).json(URL_)).rejects.toMatchObject({
        reason: 'rate_limited',
        retryAfter: wait,
      });
      expect(limited.calls).toHaveLength(1);
    }
  });

  test('an answer over the cap is refused before it is read in full', async () => {
    let pulled = 0;
    const endless = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new Uint8Array(64 * 1024));
            },
          }),
        ),
      );
    await expect(client(answers(endless).fetch).json(URL_)).rejects.toMatchObject({
      reason: 'response_too_large',
    });
    expect(pulled).toBeLessThan(40);
    const declared = answers(new Response('{}', { headers: { 'content-length': '2000000' } }));
    await expect(client(declared.fetch).json(URL_)).rejects.toMatchObject({
      reason: 'response_too_large',
    });
    const big = { text: 'x'.repeat(2_000_000) };
    expect(await client(answers(json(big)).fetch).json(URL_, { maxBytes: 8_000_000 })).toEqual(big);
  });

  test('an attempt that takes too long counts as the provider not answering', async () => {
    const hanging = answers(
      (init) =>
        new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        ),
    );
    await expect(client(hanging.fetch).json(URL_, { timeoutMs: 20 })).rejects.toMatchObject({
      reason: 'temporarily_unavailable',
    });
    expect(hanging.calls).toHaveLength(2);
  });

  test("the caller's own abort is passed on, not retried", async () => {
    const controller = new AbortController();
    controller.abort(new Error('caller gave up'));
    const call = answers(new DOMException('aborted', 'AbortError'));
    await expect(client(call.fetch).json(URL_, { signal: controller.signal })).rejects.toThrow(
      'aborted',
    );
    expect(call.calls).toHaveLength(1);
  });

  test('an empty answer is an empty object, and a gone item is null', async () => {
    expect(await client(answers(new Response(null, { status: 204 })).fetch).json(URL_)).toEqual({});
    expect(await client(answers(json({}, 404)).fetch).json(URL_, { gone: 'null' })).toBeNull();
  });
});

describe('an API key', () => {
  const urls: string[] = [];
  const seen = answers(json({ ok: 1 }));
  const fetch: Fetch = (url, init) => {
    urls.push(url instanceof Request ? url.url : url.toString());
    return seen.fetch(url, init);
  };

  test('goes in the header its placement names, never as a bearer token, and no request header replaces it', async () => {
    const http = connectorHttp({ fetch }).withKey('k1', {
      in: 'header',
      name: 'X-Api-Key',
      format: (key) => `Key ${key}`,
    });
    await http.json(URL_, { headers: { 'X-API-KEY': 'forged', 'x-other': 'kept' } });
    const headers = new Headers(seen.calls.at(-1)!.headers);
    expect(headers.get('x-api-key')).toBe('Key k1');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-other')).toBe('kept');
  });

  test('or in the query, over a parameter of the same name', async () => {
    const http = connectorHttp({ fetch }).withKey('k1', {
      in: 'query',
      name: 'api_key',
      format: (key) => key,
    });
    await http.json(URL_, { query: { api_key: 'forged', page: 2 } });
    const url = new URL(urls.at(-1)!);
    expect(url.searchParams.getAll('api_key')).toEqual(['k1']);
    expect(url.searchParams.get('page')).toBe('2');
    expect(new Headers(seen.calls.at(-1)!.headers).get('authorization')).toBeNull();
  });
});
