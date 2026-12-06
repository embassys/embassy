/**
 * Offline tests for the live-vs-mock parity verifiers: proves each verifier
 * passes when live matches the mock and fails when the live provider drifts.
 */
import { startMockEcho } from '@embassys/mock-echo';
import { startMockGoogle } from '@embassys/mock-google';
import { startMockMicrosoft } from '@embassys/mock-microsoft';
import { json } from '@embassys/mock-provider';
import { startMockTodoist } from '@embassys/mock-todoist';
import { people } from '@embassys/people';
import { describe, expect, it } from 'vite-plus/test';
import {
  verifyEchoMockParity,
  verifyGoogleMockParity,
  verifyMicrosoftMockParity,
  verifyTodoistMockParity,
} from '../src/parity.ts';

describe('live-vs-mock parity verifiers', () => {
  it('passes Google parity when live matches mock and fails on wire drift', async () => {
    const simulatedLive = await startMockGoogle();
    try {
      const settings = {
        clientId: simulatedLive.provider.clientId,
        clientSecret: simulatedLive.provider.clientSecret,
      };
      const ok = await verifyGoogleMockParity({
        settings,
        accessToken: 'google-access-kai',
        liveFetch: simulatedLive.fetch,
      });
      expect(ok.passed, JSON.stringify(ok.errors)).toBe(true);
      expect(ok.endpoints.length).toBeGreaterThanOrEqual(5);

      // Simulate Google changing `items` to a non-array or `internalDate` type drifting.
      simulatedLive.provider.setFault('GET /v1/userinfo', () =>
        json({ sub: 12345, email: people.kai.email }),
      );
      await expect(
        verifyGoogleMockParity({
          settings,
          accessToken: 'google-access-kai',
          liveFetch: simulatedLive.fetch,
        }),
      ).rejects.toThrow();

      // Simulate a valid response whose wire type differs on a non-fatal field.
      simulatedLive.provider.reset();
      simulatedLive.provider.setFault('GET /gmail/v1/users/me/messages', () =>
        json({ messages: [], resultSizeEstimate: 'not-a-number' }),
      );
      const drifted = await verifyGoogleMockParity({
        settings,
        accessToken: 'google-access-kai',
        liveFetch: simulatedLive.fetch,
      });
      expect(drifted.passed).toBe(false);
      expect(drifted.errors.some((e) => e.path === 'resultSizeEstimate')).toBe(true);
    } finally {
      await simulatedLive.close();
    }
  });

  it('passes Microsoft parity when live matches mock and fails on wire drift', async () => {
    const simulatedLive = await startMockMicrosoft();
    try {
      const settings = {
        clientId: simulatedLive.provider.clientId,
        clientSecret: simulatedLive.provider.clientSecret,
      };
      const ok = await verifyMicrosoftMockParity({
        settings,
        accessToken: 'ms-access-kai',
        liveFetch: simulatedLive.fetch,
      });
      expect(ok.passed, JSON.stringify(ok.errors)).toBe(true);
      expect(ok.endpoints.length).toBeGreaterThanOrEqual(4);

      simulatedLive.provider.setFault('GET /v1.0/me/calendars', () =>
        json({
          value: [
            {
              id: 'cal-1',
              name: 'Calendar',
              hexColor: '#0078d4',
              // Keep schema valid while changing an extra top-level array envelope.
              isDefaultCalendar: true,
            },
          ],
          unexpectedArray: [{ a: 1 }],
        }),
      );
      const drifted = await verifyMicrosoftMockParity({
        settings,
        accessToken: 'ms-access-kai',
        liveFetch: simulatedLive.fetch,
      });
      expect(drifted.passed).toBe(false);
      expect(drifted.errors.some((e) => e.path === 'unexpectedArray')).toBe(true);
    } finally {
      await simulatedLive.close();
    }
  });

  it('passes Todoist parity when live matches mock and fails on wire drift', async () => {
    const simulatedLive = await startMockTodoist();
    try {
      const settings = {
        clientId: simulatedLive.provider.clientId,
        clientSecret: simulatedLive.provider.clientSecret,
      };
      const ok = await verifyTodoistMockParity({
        settings,
        accessToken: 'todoist-access-kai',
        liveFetch: simulatedLive.fetch,
      });
      expect(ok.passed, JSON.stringify(ok.errors)).toBe(true);
      expect(ok.endpoints.length).toBeGreaterThanOrEqual(4);

      simulatedLive.provider.setFault('GET /api/v1/projects', () =>
        json({ results: [{ id: 'p1', name: 'Inbox' }], next_cursor: 42 }),
      );
      await expect(
        verifyTodoistMockParity({
          settings,
          accessToken: 'todoist-access-kai',
          liveFetch: simulatedLive.fetch,
        }),
      ).rejects.toThrow();
    } finally {
      await simulatedLive.close();
    }
  });

  it('passes Echo parity when live matches mock', async () => {
    const simulatedLive = await startMockEcho();
    try {
      const ok = await verifyEchoMockParity({
        echoUrl: 'https://postman-echo.com',
        liveFetch: simulatedLive.fetch,
      });
      expect(ok.passed, JSON.stringify(ok.errors)).toBe(true);
      expect(ok.endpoints).toHaveLength(1);
    } finally {
      await simulatedLive.close();
    }
  });
});
