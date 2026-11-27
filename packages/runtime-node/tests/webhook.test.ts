import { describe, expect, test } from 'vite-plus/test';
import { postWebhook, publicLookup } from '../src/webhook.ts';

describe('webhooks from Node', () => {
  test('never connect to a private address', async () => {
    const error = await new Promise<Error | null>((resolve) =>
      publicLookup('localhost', {}, (e) => resolve(e)),
    );
    expect(error).toMatchObject({ reason: 'blocked_address' });
    await expect(postWebhook('https://localhost:9/hook', '{}', {})).rejects.toMatchObject({
      reason: 'blocked_address',
    });
  });

  test('refuse a URL that is not allowed before resolving it', async () => {
    await expect(postWebhook('http://example.com/hook', '{}', {})).rejects.toMatchObject({
      reason: 'invalid_url',
    });
  });
});
