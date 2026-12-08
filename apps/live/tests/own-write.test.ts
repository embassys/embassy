import { describe, expect, test } from 'vite-plus/test';
import {
  callOwnWrite,
  isTransientProviderOutage,
  type ReviewOwner,
  type ReviewSummary,
} from '../src/own-write.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('callOwnWrite', () => {
  test('returns immediately when a write succeeds without holding for review', async () => {
    const requests: string[] = [];
    const owner: ReviewOwner = {
      async request(path) {
        requests.push(path);
        return jsonResponse([]);
      },
    };
    const client = {
      async callTool() {
        return {
          content: [{ type: 'text', text: 'created' }],
          structuredContent: { status: 'succeeded', data: { event_id: 'evt-1' } },
        };
      },
    };

    const result = await callOwnWrite(
      client as never,
      owner,
      'write_calendar',
      { title: 'Test' },
      { pollMs: 1, sleep: async () => {} },
    );
    expect(result.structuredContent).toEqual({
      status: 'succeeded',
      data: { event_id: 'evt-1' },
    });
    expect(requests).toEqual(['/v1/reviews']);
  });

  test('confirms a held mutation review while the MCP call waits, ignoring pre-existing reviews', async () => {
    const reviews: ReviewSummary[] = [{ review_id: 'rev-old', effect: 'mutation', yours: true }];
    let releaseCall!: (value: unknown) => void;
    const confirmed: string[] = [];

    const owner: ReviewOwner = {
      async request(path, body) {
        if (path === '/v1/reviews') return jsonResponse([...reviews]);
        if (path.startsWith('/v1/reviews/')) {
          const id = path.slice('/v1/reviews/'.length);
          expect(body).toEqual({ approve: true });
          confirmed.push(id);
          releaseCall({
            content: [{ type: 'text', text: 'confirmed' }],
            structuredContent: { status: 'succeeded', data: { event_id: 'evt-held' } },
          });
          return jsonResponse({ execution_id: id, status: 'succeeded' });
        }
        throw new Error(`unexpected ${path}`);
      },
    };

    const client = {
      callTool() {
        reviews.push({ review_id: 'rev-read', effect: 'read', yours: true });
        reviews.push({ review_id: 'rev-new', effect: 'mutation', yours: true });
        return new Promise((resolve) => {
          releaseCall = resolve;
        });
      },
    };

    const result = await callOwnWrite(
      client as never,
      owner,
      'write_calendar',
      { title: 'Held event' },
      { pollMs: 1, sleep: async () => {} },
    );
    expect(confirmed).toEqual(['rev-new']);
    expect(result.structuredContent).toEqual({
      status: 'succeeded',
      data: { event_id: 'evt-held' },
    });
  });

  test('confirms and follows up when the server returns pending_review without holding', async () => {
    const confirmed: string[] = [];
    let calls = 0;
    const owner: ReviewOwner = {
      async request(path, body) {
        if (path === '/v1/reviews') return jsonResponse([]);
        if (path === '/v1/reviews/rev-immediate') {
          expect(body).toEqual({ approve: true });
          confirmed.push('rev-immediate');
          return jsonResponse({ execution_id: 'rev-immediate', status: 'succeeded' });
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    const client = {
      async callTool() {
        calls += 1;
        if (calls === 1) {
          return {
            content: [{ type: 'text', text: 'waiting for confirmation' }],
            structuredContent: { status: 'pending_review', review_id: 'rev-immediate' },
          };
        }
        return {
          content: [{ type: 'text', text: 'done' }],
          structuredContent: { status: 'succeeded', data: { document_id: 'doc-1' } },
        };
      },
    };

    const result = await callOwnWrite(
      client as never,
      owner,
      'write_doc',
      { action: 'create', title: 'Spec' },
      { pollMs: 1, sleep: async () => {} },
    );
    expect(confirmed).toEqual(['rev-immediate']);
    expect(calls).toBe(2);
    expect(result.structuredContent).toEqual({
      status: 'succeeded',
      data: { document_id: 'doc-1' },
    });
  });

  test('retries write_doc once on transient upstream temporarily_unavailable outage', async () => {
    let calls = 0;
    const owner: ReviewOwner = {
      async request() {
        return jsonResponse([]);
      },
    };
    const client = {
      async callTool() {
        calls += 1;
        if (calls === 1) {
          return {
            content: [{ type: 'text', text: 'unknown' }],
            structuredContent: {
              status: 'unknown',
              code: 'temporarily_unavailable',
              terminal: true,
            },
          };
        }
        return {
          content: [{ type: 'text', text: 'created' }],
          structuredContent: { status: 'succeeded', data: { document_id: 'doc-retry' } },
        };
      },
    };

    const result = await callOwnWrite(
      client as never,
      owner,
      'write_doc',
      { action: 'create', title: 'Retry spec' },
      { pollMs: 1, transientRetryDelayMs: 0, sleep: async () => {} },
    );
    expect(calls).toBe(2);
    expect(result.structuredContent).toEqual({
      status: 'succeeded',
      data: { document_id: 'doc-retry' },
    });
  });

  test('does not retry send_email or non-transient failures by default', async () => {
    let sendCalls = 0;
    const owner: ReviewOwner = {
      async request() {
        return jsonResponse([]);
      },
    };
    const sendClient = {
      async callTool() {
        sendCalls += 1;
        return {
          content: [{ type: 'text', text: 'unknown' }],
          structuredContent: { status: 'unknown', code: 'temporarily_unavailable', terminal: true },
        };
      },
    };
    const sendResult = await callOwnWrite(
      sendClient as never,
      owner,
      'send_email',
      { subject: 'Test' },
      { pollMs: 1, transientRetryDelayMs: 0, sleep: async () => {} },
    );
    expect(sendCalls).toBe(1);
    expect(isTransientProviderOutage(sendResult)).toBe(true);

    let declinedCalls = 0;
    const declinedClient = {
      async callTool() {
        declinedCalls += 1;
        return {
          content: [{ type: 'text', text: 'declined' }],
          structuredContent: { status: 'declined', terminal: true },
        };
      },
    };
    const declinedResult = await callOwnWrite(
      declinedClient as never,
      owner,
      'write_doc',
      { action: 'create', title: 'Declined' },
      { pollMs: 1, transientRetryDelayMs: 0, sleep: async () => {} },
    );
    expect(declinedCalls).toBe(1);
    expect(isTransientProviderOutage(declinedResult)).toBe(false);
  });
});
