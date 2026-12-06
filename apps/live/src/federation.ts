/**
 * Autonomous two-server federation check (`LIVE_CENTRAL_API_KEY` + optional
 * `LIVE_CENTRAL_URL`): registers the primary throwaway server (`alpha`) and a
 * second throwaway server (`beta`) with Central, turns Public on for `beta`,
 * connects Google on `beta`, and runs a cross-server `read_calendar` request
 * from `alpha`'s assistant to `beta`'s owner approved through `/v1`.
 */
import { google as googleConnector } from '@embassys/connector-google';
import { Keyring, tokenContext, Vault } from '@embassys/core';
import { smoke, type SmokeResult } from '@embassys/server/testing';
import type { SettingsStore } from '@embassys/storage';
import type { Client } from '@modelcontextprotocol/client';
import type { CentralEnv } from './env.ts';
import { seedEvents, type GoogleAuthConfig, type GoogleTokens } from './google.ts';
import type { Deployment, Target } from './targets/target.ts';

/**
 * Derives valid Central tenant names (`2..31` `[a-z0-9-]` chars) for the two
 * throwaway servers in a federation run.
 */
export function centralServerNames(prefix: string, runId: string): { alpha: string; beta: string } {
  const cleanPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 15);
  const base = cleanPrefix && /^[a-z]/.test(cleanPrefix) ? cleanPrefix : 'emb-live';
  const suffix = runId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-8)
    .padStart(4, '0');
  return {
    alpha: `${base}-${suffix}-a`,
    beta: `${base}-${suffix}-b`,
  };
}

async function jsonBody<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

async function vaultOf(deployment: Deployment, secret: string): Promise<Vault> {
  const settings: SettingsStore = {
    get: async (key) => {
      const rows = await deployment.query(
        `select value from settings where key = '${key.replace(/'/g, "''")}'`,
      );
      return typeof rows[0]?.value === 'string' ? rows[0].value : null;
    },
    create: async () => false,
    swap: async () => false,
    put: async () => {
      throw new Error('read-only');
    },
  };
  return (await Keyring.open({ secret, settings })).vault;
}

export interface FederationCheckOptions {
  runId: string;
  now: Date;
  firstDay: Date;
  central: CentralEnv;
  target: Target;
  alpha: SmokeResult;
  alphaClient: Client;
  peerGoogleAuth: GoogleAuthConfig;
  peerGoogleTokens: GoogleTokens;
  askAndDecide: (
    client: Client,
    name: string,
    args: Record<string, unknown>,
    owner: SmokeResult,
    decide: (id: string) => Promise<void>,
  ) => Promise<{ id: string; result: Awaited<ReturnType<Client['callTool']>> }>;
  connectionFor: (person: SmokeResult, slug: string) => Promise<string>;
  log: (line: string) => void;
}

export async function runTwoServerFederationCheck(
  options: FederationCheckOptions,
): Promise<string> {
  const {
    runId,
    now,
    firstDay,
    central,
    target,
    alpha,
    alphaClient,
    peerGoogleAuth,
    peerGoogleTokens,
    log,
  } = options;
  const names = centralServerNames(central.namePrefix, runId);
  const secretB = Vault.generateKey() + Vault.generateKey();
  const passwordB = (Vault.generateKey() + Vault.generateKey()).slice(0, 24);
  const vars: Record<string, string> = central.url ? { CENTRAL_URL: central.url } : {};

  // 1. Register alpha with Central and confirm its owner's handle.
  await jsonBody(
    await alpha.request('/v1/admin/federation', { name: names.alpha, apiKey: central.apiKey }),
    `registering ${names.alpha} with Central`,
  );
  await jsonBody(
    await alpha.request('/v1/me', { handle: 'alpha' }, 'PATCH'),
    `setting handle on ${names.alpha}`,
  );
  log(`registered ${names.alpha} with Central`);

  // 2. Deploy beta as a second throwaway server, register it, and enable Public.
  const betaDeployment = await target.deploy({
    runId: `${runId}-b`,
    vars,
    secrets: { EMBASSY_SECRET: secretB },
    log: (line) => log(`beta: ${line}`),
  });
  try {
    const beta = await smoke({
      base: betaDeployment.url,
      signIn: { email: 'peer@example.com', password: passwordB },
      setup: {
        secret: secretB,
        google: { clientId: peerGoogleAuth.clientId, clientSecret: peerGoogleAuth.clientSecret },
      },
      log: (step) => log(`beta: ${step}`),
    });
    await jsonBody(
      await beta.request('/v1/admin/federation', { name: names.beta, apiKey: central.apiKey }),
      `registering ${names.beta} with Central`,
    );
    await jsonBody(
      await beta.request('/v1/admin/federation/public/on', {}),
      `making ${names.beta} public`,
    );
    await jsonBody(
      await beta.request('/v1/me', { handle: 'beta' }, 'PATCH'),
      `setting handle on ${names.beta}`,
    );

    const vault = await vaultOf(betaDeployment, secretB);
    const identity = await googleConnector.auth.identify(
      { accessToken: peerGoogleTokens.accessToken },
      (input, init) => fetch(input, init),
    );
    const key = { ownerId: beta.owner.id, connector: 'google', subject: identity.subject };
    await betaDeployment.addConnection({
      ...key,
      label: identity.label,
      scopes: peerGoogleTokens.scopes,
      accessToken: await vault.seal(
        peerGoogleAuth.mode === 'oauth' ? 'expired-access-token' : peerGoogleTokens.accessToken,
        tokenContext(key, 'access'),
      ),
      refreshToken:
        peerGoogleAuth.mode === 'oauth'
          ? await vault.seal(peerGoogleAuth.refreshToken, tokenContext(key, 'refresh'))
          : null,
      expiresAt:
        peerGoogleAuth.mode === 'oauth'
          ? new Date(now.getTime() - 60_000)
          : peerGoogleTokens.expiresAt,
    });

    const event = {
      key: 'federation-sync',
      title: `Embassy federation sync ${runId}`,
      start: new Date(firstDay.getTime() + 6 * 3600_000),
      end: new Date(firstDay.getTime() + 7 * 3600_000),
    };
    await seedEvents(peerGoogleTokens.accessToken, runId, [event]);

    const window = {
      from: new Date(firstDay.getTime() - 12 * 3600_000).toISOString(),
      to: new Date(firstDay.getTime() + 2 * 24 * 3600_000).toISOString(),
    };
    const until = new Date(now.getTime() + 24 * 3600_000).toISOString();

    // 3. Ask beta@<names.beta> from alpha's assistant and approve on beta.
    const asked = await options.askAndDecide(
      alphaClient,
      'read_calendar',
      {
        target: `beta@${names.beta}`,
        show_titles: true,
        ...window,
        purpose: `Federation calendar check (${runId})`,
      },
      beta,
      async (id) => {
        await jsonBody(
          await beta.request(`/v1/requests/${id}/approve`, {
            guardrails: { before_release: false },
            bindings: { calendars: ['primary'] },
            connection_ids: [await options.connectionFor(beta, 'google_calendar')],
            expiry: { mode: 'until', until },
            returned_fields: ['id', 'title', 'time', 'status'],
          }),
          'approving cross-server request',
        );
      },
    );

    const output = asked.result.structuredContent as
      | { status?: string; data?: { records?: { title: string }[] } }
      | undefined;
    if (asked.result.isError || output?.status !== 'succeeded') {
      throw new Error(
        `cross-server read_calendar answered ${JSON.stringify(asked.result.structuredContent ?? asked.result.content)}`,
      );
    }
    if (!output.data?.records?.some((r) => r.title === event.title)) {
      throw new Error(
        `"${event.title}" missing from cross-server records: ${JSON.stringify(output.data?.records)}`,
      );
    }
    return `registered ${names.alpha} and ${names.beta}; cross-server read_calendar approved and returned seeded event`;
  } finally {
    await betaDeployment.destroy();
    log(`removed beta deployment (${names.beta})`);
  }
}
