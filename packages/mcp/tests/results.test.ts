/** What a tool returns for each way a call ends, written without a server. */
import { idOf } from '@embassys/storage';
import type { Capability } from '@embassys/connector-sdk';
import { AccessError, appLinks, type AppLinks, type CallOutcome } from '@embassys/core';
import { describe, expect, test } from 'vite-plus/test';
import { explain } from '../src/copy.ts';
import { FILES_EXTENSION } from '../src/protocol-ids.ts';
import {
  attachmentResult,
  failure,
  outcomeResult,
  refused,
  withContinuation,
  type ResultContext,
} from '../src/results.ts';

const links = appLinks('https://tenant.example');
/** A deployment that serves its pages somewhere else. */
const elsewhere: AppLinks = {
  ...links,
  connections: () => 'https://acme.example/accounts',
  request: (id) => `https://acme.example/r/${id}`,
  review: (id) => `https://acme.example/check/${id}`,
  sharedPermission: (id) => `https://acme.example/p/${id}`,
};

const read = {
  id: 'email.search',
  toolName: 'read_email',
  effect: 'read',
  list: { records: 'messages', cursor: { input: 'cursor', output: 'next_cursor' } },
} as unknown as Capability<unknown>;
const write = { id: 'email.send', toolName: 'send_email', effect: 'write' } as Capability<unknown>;

const olive = {
  id: idOf('user', 'owner'),
  email: 'olive@example.com',
  username: 'olive',
  name: 'Olive',
};
const sam = { id: idOf('user', 'sam'), email: 'sam@example.com', username: 'sam', name: 'Sam' };
const request = {
  id: 'req-1',
  requestExpiresAt: new Date('2026-10-20T00:00:00Z'),
} as never;
const asOlive: ResultContext = { callerId: 'owner', links };

const structured = (result: { structuredContent?: unknown }) =>
  result.structuredContent as Record<string, unknown>;

describe('refusals', () => {
  test('those answered as a status keep the status, the rest are errors with the reason', () => {
    expect(refused(new AccessError('not_connected'), links)).toEqual({
      content: [
        {
          type: 'text',
          text: 'No account is connected for this yet. The owner can connect one at https://tenant.example/app/connections.',
        },
      ],
      structuredContent: {
        status: 'connection_unavailable',
        code: 'connection_required',
        stage: 'complete',
        terminal: true,
        next_step:
          'No account is connected for this yet. The owner can connect one at https://tenant.example/app/connections.',
      },
    });
    const accounts = [{ account_id: 'a', account: 'Work' }];
    expect(
      structured(refused(new AccessError('account_required', 'Work', { accounts }), links)),
    ).toMatchObject({ status: 'account_required', accounts, stage: 'execution' });
    expect(refused(new AccessError('rate_limited', undefined, { retryAfter: 7 }), links)).toEqual(
      failure('The provider is rate limiting requests. Try again in 7 seconds.', 'rate_limited', 7),
    );
    expect(refused(new AccessError('execution_not_found'), links).structuredContent).toEqual({
      error: 'execution_not_found',
    });
  });

  test('name the deployment’s pages, and an unknown reason by its code', () => {
    expect(explain(new AccessError('reconnect_required'), elsewhere)).toBe(
      'The connected account needs to be connected again at https://acme.example/accounts.',
    );
    expect(explain(new AccessError('provider_configuration_error'), links)).toContain(
      'https://tenant.example/app/admin',
    );
    expect(explain(new AccessError('toString' as never), links)).toBe(
      'The request failed (toString).',
    );
    expect(explain(new AccessError('cursor_invalid', 'bad cursor'), links)).toBe(
      'cursor_invalid: bad cursor',
    );
  });
});

describe('outcomes', () => {
  test('your own request waits at the page that approves it', () => {
    const outcome: CallOutcome = { status: 'waiting', owner: olive, request, created: true };
    const result = outcomeResult(read, {}, outcome, { callerId: 'owner', links: elsewhere });
    expect(structured(result)).toMatchObject({
      status: 'waiting',
      request_id: 'req-1',
      owner: { handle: 'olive', display_name: 'Olive' },
      approve_url: 'https://acme.example/r/req-1',
      stage: 'permission',
      terminal: false,
    });
    expect(structured(result).next_step).toContain(
      'they connect one at https://acme.example/accounts',
    );
    // The model reads the link too where the client keeps structuredContent for its card.
    expect(result.content.map((c) => (c as { text: string }).text).join(' ')).toContain(
      'https://acme.example/r/req-1',
    );
  });

  test('someone else’s waits for them, checked again in five minutes', () => {
    const outcome: CallOutcome = { status: 'waiting', owner: sam, request, created: false };
    const output = structured(outcomeResult(read, {}, outcome, asOlive));
    expect(output).toMatchObject({
      check_after_seconds: 300,
      message: 'Waiting for Sam to approve.',
    });
    expect(output.approve_url).toBeUndefined();
    expect(output.next_step).toMatch(/^Still waiting for Sam;/);
  });

  test('someone with no account yet was emailed, and the result says so', () => {
    const guest = { ...sam, invited: true };
    const outcome: CallOutcome = { status: 'waiting', owner: guest, request, created: true };
    const output = structured(outcomeResult(read, {}, outcome, asOlive));
    expect(output).toMatchObject({
      status: 'waiting',
      owner_status: 'invited',
      check_after_seconds: 300,
      terminal: false,
      message: "Waiting for Sam, who doesn't have an account yet and was emailed the request.",
    });
    expect(output.next_step).toContain('that they have no account yet and were emailed');
    // Anyone with an account has no owner status.
    expect(
      structured(outcomeResult(read, {}, { ...outcome, owner: sam }, asOlive)).owner_status,
    ).toBeUndefined();
  });

  test('a write the user confirms first names its review page and the action stage', () => {
    const action = {
      id: 'act-1',
      holderCheck: true,
      reviewExpiresAt: new Date('2026-10-18T00:00:00Z'),
    } as never;
    const outcome: CallOutcome = {
      status: 'pending_review',
      owner: sam,
      request,
      action,
      created: true,
    };
    expect(
      structured(outcomeResult(write, {}, outcome, { callerId: 'owner', links: elsewhere })),
    ).toMatchObject({
      review_id: 'act-1',
      checked_by: 'you',
      review_url: 'https://acme.example/check/act-1',
      stage: 'action_review',
      message: 'Waiting for you to confirm this.',
    });
  });

  test('a blocked assistant is pointed at the permission', () => {
    const outcome: CallOutcome = { status: 'assistant_blocked', owner: sam, request };
    expect(structured(outcomeResult(read, {}, outcome, asOlive))).toMatchObject({
      permission_url: 'https://tenant.example/app/shared/permissions/req-1',
      stage: 'permission',
      terminal: true,
    });
  });

  test('blocked on your own accounts names the tool, the accounts and where to change it (D263)', () => {
    const outcome: CallOutcome = {
      status: 'assistant_blocked',
      owner: olive,
      request,
      own: {
        blocked: [
          { id: idOf('connection', 'c-1'), label: 'kai@example.com' },
          { id: idOf('connection', 'c-2'), label: 'kai@work.com' },
        ],
        tool: 'Read emails',
      },
    };
    const result = outcomeResult(read, {}, outcome, asOlive);
    expect(structured(result)).toMatchObject({
      status: 'assistant_blocked',
      code: 'own_agent_blocked',
      left_out: [
        { account: 'kai@example.com', reason: 'own_agent_blocked' },
        { account: 'kai@work.com', reason: 'own_agent_blocked' },
      ],
      settings_url: 'https://tenant.example/app/agents',
      stage: 'permission',
      terminal: true,
      message:
        "You've blocked this assistant from “Read emails” on kai@example.com and kai@work.com.",
    });
  });

  test('a read of your own data names the accounts you blocked it from (D187)', () => {
    const outcome = {
      status: 'succeeded',
      owner: olive,
      permission: null,
      leftOut: [{ id: 'c-2', label: 'kai@work.com' }],
      result: {
        output: { messages: [], next_cursor: null },
        accounts: [{ label: 'kai@example.com', connector: 'google' }],
        skipped: [],
      },
    } as unknown as CallOutcome;
    const result = outcomeResult(read, {}, outcome, { callerId: 'owner', links });
    expect(result.content?.[0]).toEqual({
      type: 'text',
      text: 'From kai@example.com (google). Not read: kai@work.com (the user blocked this assistant from it).',
    });
    expect(structured(result)).toMatchObject({
      status: 'succeeded',
      left_out: [{ account: 'kai@work.com', reason: 'own_agent_blocked' }],
    });
  });

  test('a declined request is final', () => {
    const outcome: CallOutcome = { status: 'declined', owner: sam, request };
    const result = outcomeResult(read, {}, outcome, asOlive);
    expect(result.content).toEqual([
      {
        type: 'text',
        text:
          'Sam declined this request. Sam declined this request. Nothing was shared or sent. ' +
          'Only call read_email again if the user asks you to ask again.',
      },
      { type: 'text', text: JSON.stringify(structured(result)) },
    ]);
    expect(withContinuation(result, 'read_email', { query_search: 'x' })).toBe(result);
  });

  test('a withdrawn request says the user withdrew it, not the owner', () => {
    const outcome: CallOutcome = { status: 'withdrawn', owner: sam, request };
    const result = outcomeResult(read, {}, outcome, asOlive);
    expect(result.content).toEqual([
      {
        type: 'text',
        text:
          'You withdrew this request. You withdrew this request. Nothing was shared or sent. ' +
          'Only call read_email again if the user asks you to ask again.',
      },
      { type: 'text', text: JSON.stringify(structured(result)) },
    ]);
  });

  test('a read names the accounts read and, for the owner, where to connect one again', () => {
    const outcome = {
      status: 'succeeded',
      owner: olive,
      permission: null,
      result: {
        output: { messages: [{ id: 'm' }], next_cursor: 'n', warning: 'w' },
        accounts: [{ label: 'Work', connector: 'google' }],
        skipped: [{ label: 'Home', reason: 'reconnect_required' }],
      },
    } as unknown as CallOutcome;
    const result = outcomeResult(read, {}, outcome, { callerId: 'owner', links: elsewhere });
    expect(result.content?.[0]).toEqual({
      type: 'text',
      text: 'From Work (google). Not read: Home (needs connecting again at https://acme.example/accounts).',
    });
    expect(structured(result)).toMatchObject({
      status: 'succeeded',
      data: { records: [{ id: 'm' }], next_cursor: 'n', warning: 'w' },
      view: { kind: 'email.search', attachment_downloads: false },
      stage: 'complete',
    });
  });

  test('a call still open carries how to follow it', () => {
    const outcome: CallOutcome = { status: 'waiting', owner: sam, request, created: true };
    const result = withContinuation(outcomeResult(read, {}, outcome, asOlive), 'read_email', {
      query_search: 'from:sam',
    });
    expect(structured(result).continuation).toEqual({
      tool: 'read_email',
      arguments: { query_search: 'from:sam', request_id: 'req-1' },
    });
  });

  test('upload_required returns upload slots and skips continuation (D271)', () => {
    const expiresAt = new Date('2026-10-18T12:15:00Z');
    const outcome: CallOutcome = {
      status: 'upload_required',
      owner: sam,
      uploads: [
        {
          uploadId: idOf('upload', 'upl-1'),
          filename: 'report.pdf',
          mediaType: 'application/pdf',
          expectedBytes: 420,
          token: 'sealed-token',
          expiresAt,
        },
      ],
    };
    const result = withContinuation(
      outcomeResult(write, {}, outcome, {
        ...asOlive,
        publicUrl: 'https://tenant.example/',
      }),
      'send_email',
      {
        to: 'bob@example.com',
        attachments: [{ filename: 'report.pdf', media_type: 'application/pdf', size_bytes: 420 }],
      },
    );
    expect(structured(result)).toMatchObject({
      status: 'upload_required',
      stage: 'upload',
      terminal: false,
      owner: { handle: 'sam', display_name: 'Sam' },
      uploads: [
        {
          upload_id: 'upl-1',
          filename: 'report.pdf',
          media_type: 'application/pdf',
          size_bytes: 420,
          upload_url: 'https://tenant.example/v1/attachment-upload/upl-1',
          upload_token: 'sealed-token',
          expires_at: expiresAt.toISOString(),
        },
      ],
    });
    expect(structured(result).continuation).toBeUndefined();
  });

  test('attachmentResult returns browser link, HTTP endpoint, MCP token, and /files _meta (D282)', () => {
    const expiresAt = new Date('2026-10-18T12:01:00Z');
    const sha = 'a'.repeat(64);
    const result = attachmentResult(
      {
        status: 'succeeded',
        owner: sam,
        capability: 'email.search',
        executionId: idOf('execution', 'exec-1'),
        file: {
          filename: 'invoice.pdf',
          mediaType: 'application/pdf',
          sizeBytes: 1234,
          sha256: sha,
        },
        token: 'sealed-dl-token',
        expiresAt,
      },
      'https://tenant.example/',
    );
    expect(structured(result)).toMatchObject({
      status: 'succeeded',
      execution_id: 'exec-1',
      download_url: 'https://tenant.example/v1/attachment-download#exec-1/sealed-dl-token',
      download_endpoint: 'https://tenant.example/v1/attachment-download/exec-1',
      download_token: 'sealed-dl-token',
      sha256: sha,
      expires_at: expiresAt.toISOString(),
      view: {
        kind: 'email.search',
        download_url: 'https://tenant.example/v1/attachment-download#exec-1/sealed-dl-token',
      },
      data: {
        records: [
          {
            attachments: [
              {
                filename: 'invoice.pdf',
                media_type: 'application/pdf',
                size_bytes: 1234,
                sha256: sha,
              },
            ],
          },
        ],
        next_cursor: null,
      },
    });
    expect(String(structured(result).next_step)).toContain('X-Download-Token');
    expect(String(structured(result).next_step)).toContain('download_attachment');
    expect(result._meta).toEqual({
      [FILES_EXTENSION]: {
        downloads: [
          {
            path: '/v1/attachment-download/exec-1',
            credentials: 'include',
            headers: { 'X-Download-Token': 'sealed-dl-token' },
            filename: 'invoice.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1234,
            sha256: sha,
            expiresAt: expiresAt.toISOString(),
          },
        ],
      },
    });
  });
});
