/**
 * Hermetic regression guard for the live E2E harness (`apps/live`).
 *
 * Runs during `pnpm test` on every PR against a real in-process Embassy server
 * (`createEmbassy` + PGlite + local mock providers) using the exact same live
 * helpers (`smoke`, `customConnectorFlow`, `allowOwnReads`, `callToolWithView`,
 * `callOwnWrite`, `assertCalendarCardText`) as `apps/live/src/run.ts`.
 *
 * Any server or protocol change that breaks the live test suite (such as
 * default tool permissions, card resource discovery, or custom-connector
 * actions) fails here before merge instead of breaking the scheduled `e2e-live`
 * run later.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Keyring, tokenContext, Vault } from '@embassys/core';
import { startMockEcho } from '@embassys/mock-echo';
import { startMockGoogle } from '@embassys/mock-google';
import { routeToMocks } from '@embassys/mock-provider';
import { startMockTodoist } from '@embassys/mock-todoist';
import { people } from '@embassys/people';
import { nodeHandler } from '@embassys/runtime-node';
import { createEmbassy } from '@embassys/server';
import { smoke } from '@embassys/server/testing';
import type { Id } from '@embassys/storage';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { assertCalendarCardText, type CalendarCardRecord } from '../src/calendar-card.ts';
import { seedEventsFor } from '../src/cases.ts';
import { customConnectorFlow } from '../src/custom.ts';
import { allowOwnReads, callToolWithView, mcpClient } from '../src/harness.ts';
import { callOwnWrite } from '../src/own-write.ts';

const GOOGLE_ACCESS_TOKEN = 'live-harness-google-access';
const GOOGLE_REFRESH_TOKEN = 'live-harness-google-refresh';
const TODOIST_ACCESS_TOKEN = 'live-harness-todoist-access';

describe('live harness against in-process Embassy server', () => {
  const now = new Date();
  const seeded = seedEventsFor(now);

  let baseUrl = '';
  let secret = '';
  let closeAll: (() => Promise<void>) | undefined;
  let storageHarness: Awaited<ReturnType<typeof testStorage>>;

  beforeAll(async () => {
    secret = Vault.generateKey() + Vault.generateKey();
    const [google, todoist, echo, harness] = await Promise.all([
      startMockGoogle({
        accounts: [
          {
            sub: 'live-harness-google-sub',
            email: people.olive.email,
            accessToken: GOOGLE_ACCESS_TOKEN,
            refreshToken: GOOGLE_REFRESH_TOKEN,
            events: seeded.map((event) => ({
              id: `evt-${event.key}`,
              summary: event.title,
              location: event.location,
              start: { dateTime: event.start.toISOString(), timeZone: 'UTC' },
              end: { dateTime: event.end.toISOString(), timeZone: 'UTC' },
            })),
            messages: [
              {
                id: 'msg-1',
                from: `${people.kai.name} <${people.kai.email}>`,
                to: [people.olive.email],
                subject: 'Live harness check',
                receivedAt: now.toISOString(),
                snippet: 'Receipt attached',
                bodyText: 'Receipt attached for the live harness.',
              },
            ],
          },
        ],
      }),
      startMockTodoist({
        accounts: [
          {
            id: 'live-harness-todoist-sub',
            email: people.olive.email,
            fullName: people.olive.name,
            accessToken: TODOIST_ACCESS_TOKEN,
            projects: [{ id: 'inbox', name: 'Inbox' }],
            tasks: [
              {
                id: 'task-1',
                content: 'Verify live harness task read',
                project_id: 'inbox',
              },
            ],
          },
        ],
      }),
      startMockEcho(),
      testStorage(),
    ]);
    storageHarness = harness;
    const router = routeToMocks([google, todoist, echo], { strict: true });

    const embassy = await createEmbassy({
      secret,
      storage: harness.storage,
      platform: {
        connectorFetch: router.connectorFetch,
        publicFetch: router.fetch,
        fetch: router.fetch,
        fetchClientMetadata: async (input) => {
          const url = input instanceof Request ? input.url : String(input);
          return new Response(`unexpected client metadata fetch: ${url}`, { status: 404 });
        },
      },
      timing: { requestWaitMs: 0 },
    });

    const server = createServer(nodeHandler({ start: async () => embassy }));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    closeAll = async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      });
      await Promise.all([harness.close(), google.close(), todoist.close(), echo.close()]);
    };
  }, 30_000);

  afterAll(async () => {
    await closeAll?.();
  }, 30_000);

  test('executes smoke, customConnectorFlow, allowOwnReads, callToolWithView, and callOwnWrite end-to-end', async () => {
    const result = await smoke({
      base: baseUrl,
      signIn: { email: people.olive.email, password: 'live-harness-password-123' },
      setup: { secret },
    });
    const request = (path: string, body?: unknown, method?: string) =>
      result.request(path, body, method);

    // 1. Not-connected read_calendar waits for the owner.
    const notConnected = result.readCalendar.structuredContent as { status?: string } | undefined;
    expect(notConnected?.status).toBe('waiting');

    // 2. Custom connector flow (publish -> connect -> allowOwnReads -> find/get/run_action).
    const customClient = await mcpClient(result.mcpUrl, result.accessToken);
    try {
      const customSummary = await customConnectorFlow(request, customClient);
      expect(customSummary).toContain('echo_name');
    } finally {
      await customClient.close();
    }

    // 3. Configure & connect Google + Todoist (as run.ts does via storage + allowOwnReads).
    const savedGoogle = await request('/v1/admin/connectors/google', {
      clientId: 'mock-google-client.apps.googleusercontent.com',
      clientSecret: 'mock-google-secret',
    });
    expect(savedGoogle.status).toBe(200);
    const savedTodoist = await request('/v1/admin/connectors/todoist', {
      clientId: 'mock-todoist-client',
      clientSecret: 'mock-todoist-secret',
    });
    expect(savedTodoist.status).toBe(200);

    const vault = (await Keyring.open({ secret, settings: storageHarness.storage.system.settings }))
      .vault;
    const ownerId = result.owner.id as Id<'user'>;
    const googleKey = {
      ownerId,
      connector: 'google',
      subject: 'live-harness-google-sub',
    };
    await storageHarness.storage.system.connections.save({
      ...googleKey,
      label: people.olive.email,
      scopes: [
        'https://www.googleapis.com/auth/calendar.events.readonly',
        'https://www.googleapis.com/auth/calendar.events.owned',
        'https://www.googleapis.com/auth/gmail.readonly',
      ],
      accessToken: await vault.seal(GOOGLE_ACCESS_TOKEN, tokenContext(googleKey, 'access')),
      refreshToken: await vault.seal(GOOGLE_REFRESH_TOKEN, tokenContext(googleKey, 'refresh')),
      expiresAt: new Date(now.getTime() + 3600_000),
    });

    const todoistKey = {
      ownerId,
      connector: 'todoist',
      subject: 'live-harness-todoist-sub',
    };
    await storageHarness.storage.system.connections.save({
      ...todoistKey,
      label: people.olive.email,
      scopes: ['data:read_write'],
      accessToken: await vault.seal(TODOIST_ACCESS_TOKEN, tokenContext(todoistKey, 'access')),
      refreshToken: null,
      expiresAt: new Date(now.getTime() + 3600_000),
    });

    const allowed = await allowOwnReads(request);
    expect(allowed).toBeGreaterThanOrEqual(3);

    // 4. Live read probes via callToolWithView return succeeded records (not waiting).
    const firstDay = seeded[0]!.start;
    const calView = await callToolWithView(result.mcpUrl, result.accessToken, 'read_calendar', {
      target: result.owner.email,
      show_titles: true,
      from: new Date(firstDay.getTime() - 12 * 3600_000).toISOString(),
      to: new Date(firstDay.getTime() + 7 * 24 * 3600_000).toISOString(),
    });
    expect(calView.result.isError).not.toBe(true);
    const calRecords =
      (calView.result.structuredContent as { data?: { records?: CalendarCardRecord[] } })?.data
        ?.records ?? [];
    expect(calRecords.map((r) => r.title)).toEqual(
      expect.arrayContaining(seeded.map((s) => s.title)),
    );
    expect(() =>
      assertCalendarCardText(
        `owner shared ${calRecords.length} events\n${seeded[0]!.title}`,
        calRecords,
        seeded.length,
      ),
    ).not.toThrow();

    const emailView = await callToolWithView(result.mcpUrl, result.accessToken, 'read_email', {
      target: result.owner.email,
      query_search: 'date:[2020-01-01 TO *]',
      page_size: 3,
    });
    expect(emailView.result.isError).not.toBe(true);
    const emailData =
      (
        emailView.result.structuredContent as {
          data?: { untrusted_content?: boolean; records?: unknown[] };
        }
      )?.data ?? {};
    expect(emailData.untrusted_content).toBe(true);
    expect(emailData.records?.length).toBe(1);

    const taskView = await callToolWithView(result.mcpUrl, result.accessToken, 'read_tasks', {
      target: result.owner.email,
      page_size: 10,
    });
    expect(taskView.result.isError).not.toBe(true);
    const taskRecords =
      (taskView.result.structuredContent as { data?: { records?: { title?: string }[] } })?.data
        ?.records ?? [];
    expect(taskRecords.map((t) => t.title)).toContain('Verify live harness task read');

    // 5. Own write via callOwnWrite (approves review and completes).
    const writeClient = await mcpClient(result.mcpUrl, result.accessToken);
    try {
      const start = new Date(firstDay.getTime() + 2 * 24 * 3600_000);
      const written = await callOwnWrite(
        writeClient,
        result,
        'write_calendar',
        {
          target: result.owner.email,
          from: start.toISOString(),
          to: new Date(start.getTime() + 30 * 60_000).toISOString(),
          title: 'Live harness write check',
        },
        { pollMs: 25 },
      );
      expect(written.isError).not.toBe(true);
      const writtenId = (written.structuredContent as { data?: { event_id?: string } })?.data
        ?.event_id;
      expect(typeof writtenId).toBe('string');
    } finally {
      await writeClient.close();
    }
  }, 30_000);
});
