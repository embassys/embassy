/**
 * Runs an owner's own-account write MCP tool and confirms the held review
 * through `/v1/reviews/:id` (D263). Handles both servers that hold the MCP
 * call open while waiting for confirmation and servers that return
 * `pending_review` or `waiting` immediately.
 */
import type { Client } from '@modelcontextprotocol/client';

export interface ReviewOwner {
  request(path: string, body?: unknown, method?: string): Promise<Response>;
}

export interface ReviewSummary {
  review_id: string;
  effect?: string;
  yours?: boolean;
}

export interface CallOwnWriteOptions {
  callTimeoutMs?: number;
  pollMs?: number;
  maxPollAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Number of retries when the upstream provider returns a transient outage
   * (`code: 'temporarily_unavailable'`). Defaults to `1` for idempotent/cleaned-up
   * test writes (`write_doc`, `write_calendar`) and `0` for `send_email`.
   */
  transientRetries?: number;
  transientRetryDelayMs?: number;
}

type ToolCallResult = Awaited<ReturnType<Client['callTool']>>;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Identifies a transient upstream provider outage reported by Embassy
 * (for example a Google Docs / Calendar 5xx returning `status: 'unknown',
 * code: 'temporarily_unavailable'`). Never matches policy refusals, declines,
 * auth errors, or invalid inputs.
 */
export function isTransientProviderOutage(result: ToolCallResult): boolean {
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  const code = typeof sc.code === 'string' ? sc.code : typeof sc.error === 'string' ? sc.error : '';
  return code === 'temporarily_unavailable';
}

async function parseJson<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

async function listReviews(owner: ReviewOwner): Promise<ReviewSummary[]> {
  return parseJson<ReviewSummary[]>(await owner.request('/v1/reviews'), 'listing reviews');
}

async function approveReview(owner: ReviewOwner, reviewId: string): Promise<void> {
  await parseJson(
    await owner.request(`/v1/reviews/${reviewId}`, { approve: true }),
    `confirming review ${reviewId}`,
  );
}

async function callOwnWriteOnce(
  client: Pick<Client, 'callTool'>,
  owner: ReviewOwner,
  name: string,
  args: Record<string, unknown>,
  options: CallOwnWriteOptions,
): Promise<ToolCallResult> {
  const callTimeoutMs = options.callTimeoutMs ?? 150_000;
  const pollMs = options.pollMs ?? 500;
  const maxPollAttempts = options.maxPollAttempts ?? 90;
  const sleep = options.sleep ?? defaultSleep;

  const existing = await listReviews(owner);
  const seen = new Set(existing.map((item) => item.review_id));

  let settled = false;
  const call = client
    .callTool({ name, arguments: args }, { timeout: callTimeoutMs })
    .finally(() => {
      settled = true;
    });
  const done = call.then(
    () => undefined,
    () => undefined,
  );

  let approvedReviewId: string | null = null;
  for (let attempt = 0; attempt < maxPollAttempts && !settled; attempt++) {
    await Promise.race([sleep(pollMs), done]);
    if (settled) break;
    const reviews = await listReviews(owner);
    const match = reviews.find(
      (item) => !seen.has(item.review_id) && item.effect === 'mutation' && item.yours !== false,
    );
    if (match) {
      await approveReview(owner, match.review_id);
      approvedReviewId = match.review_id;
      break;
    }
  }

  let result = await call;
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  const status = typeof sc.status === 'string' ? sc.status : '';
  const reviewId = typeof sc.review_id === 'string' ? sc.review_id : null;
  const requestId = typeof sc.request_id === 'string' ? sc.request_id : null;

  if (status === 'pending_review') {
    if (reviewId && reviewId !== approvedReviewId) {
      await approveReview(owner, reviewId);
      approvedReviewId = reviewId;
    }
    result = await client.callTool({ name, arguments: args }, { timeout: callTimeoutMs });
  } else if (status === 'running' && approvedReviewId) {
    result = await client.callTool({ name, arguments: args }, { timeout: callTimeoutMs });
  } else if (status === 'waiting' && requestId) {
    await parseJson(
      await owner.request(`/v1/requests/${requestId}/approve`, {
        guardrails: { before_mutation: false },
      }),
      `approving request ${requestId}`,
    );
    result = await client.callTool(
      { name, arguments: { ...args, request_id: requestId } },
      { timeout: callTimeoutMs },
    );
  }

  return result;
}

/**
 * Invokes `name` for the owner's own assistant, approves any mutation review
 * held for owner confirmation, and returns the completed tool result.
 *
 * Retries once on transient upstream provider outages (`temporarily_unavailable`)
 * for test writes whose artifacts are tagged for janitor cleanup (`write_doc`,
 * `write_calendar`), while leaving `send_email` at zero retries and never masking
 * non-transient failures.
 */
export async function callOwnWrite(
  client: Pick<Client, 'callTool'>,
  owner: ReviewOwner,
  name: string,
  args: Record<string, unknown>,
  options: CallOwnWriteOptions = {},
): Promise<ToolCallResult> {
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.transientRetries ?? (name === 'send_email' ? 0 : 1);
  const retryDelayMs = options.transientRetryDelayMs ?? 3_000;

  let result = await callOwnWriteOnce(client, owner, name, args, options);
  for (let attempt = 0; attempt < retries && isTransientProviderOutage(result); attempt++) {
    await sleep(retryDelayMs);
    result = await callOwnWriteOnce(client, owner, name, args, options);
  }
  return result;
}
