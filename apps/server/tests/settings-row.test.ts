/**
 * The settings row across the change to connector entries (D110): a row the
 * release before wrote (Google's client under `google`, its secret sealed as
 * `settings/google`) still opens; what this release writes, the release
 * before still reads, Google's client included, during a rolling deploy or
 * after a revert; and a connector the server no longer has keeps what it had.
 */
import { Keyring } from '@embassys/core';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { ConnectorPlugins, defaultConnectors } from '../src/connectors.ts';
import { Settings, SETTINGS_KEY } from '../src/settings.ts';
import { SECRET } from './helpers.ts';

/**
 * Written by the server before connector plugins (`origin/main` at dc1dd54)
 * with the tests' deploy secret: its data key and the settings row as they
 * were stored, with Google's client, a project, a consent page of the
 * deployment's and Google Docs turned off.
 */
const VERSION_1 = {
  data_key:
    'v1.uuruDh3VgBXMrks8.ktiDKCjfRTa-qKGk5ok7unyqReeO3rvS79jYaJxG3081FbqY5mUGL7GbBviaznSCB8ZSKPOACbsirW8',
  settings:
    '{"version":1,"publicUrl":"https://embassy.example.com","serverName":"embassy.example.com","google":{"clientId":"123-abc.apps.googleusercontent.com","clientSecret":"v1.DrboZYDHrcUOTmQ1.vo7VjdkrnNyGqrh1yUHbnPk19i2VeUDqq9w5LCM","project":"embassy-family1","authorizeUrl":"https://consent.example.com/authorize"},"servicesOff":["google_docs"]}',
};

/**
 * The row's schema in the release before connector plugins, copied as it is
 * from `apps/server/src/settings.ts` at `origin/main` dc1dd54 (its `publicUrl`
 * check left out, as these rows' address passes both).
 */
const previousStored = z.object({
  version: z.literal(1),
  publicUrl: z.url(),
  serverName: z.string().min(1).max(80),
  google: z
    .object({
      clientId: z.string(),
      clientSecret: z.string(),
      project: z.string().optional(),
      authorizeUrl: z.string().optional(),
    })
    .optional(),
  mail: z.object({ provider: z.string(), settings: z.string() }).optional(),
  oidc: z
    .object({
      issuer: z.string(),
      clientId: z.string(),
      clientSecret: z.string(),
      label: z.string(),
      scopes: z.array(z.string()),
      signUp: z.enum(['invite', 'open']),
    })
    .optional(),
  passwordSignIn: z.literal(false).optional(),
  federation: z
    .object({
      name: z.string(),
      signingKey: z.string(),
      apiKey: z.string().optional(),
      acceptsExternal: z.boolean().optional(),
    })
    .optional(),
  contact: z.string().optional(),
  privacyUrl: z.string().optional(),
  termsUrl: z.string().optional(),
  servicesOff: z.array(z.string()).optional(),
  signInLinks: z.boolean().optional(),
  writeReviewMinutes: z.number().int().optional(),
});

const GOOGLE = {
  settings: {
    clientId: '123-abc.apps.googleusercontent.com',
    clientSecret: 'google-secret',
    authorizeUrl: 'https://consent.example.com/authorize',
  },
  project: 'embassy-family1',
};

let harness: Awaited<ReturnType<typeof testStorage>>;

async function vault() {
  return (await Keyring.open({ secret: SECRET, settings: harness.storage.system.settings })).vault;
}

async function settingsWith(plugins = defaultConnectors()) {
  const keyring = await Keyring.open({ secret: SECRET, settings: harness.storage.system.settings });
  return new Settings(
    harness.storage.system.settings,
    keyring.vault,
    undefined,
    undefined,
    new ConnectorPlugins(plugins),
  );
}

async function loaded(settings: Settings) {
  const raw = (await settings.raw())!;
  return { raw, settings: await settings.open(raw) };
}

beforeAll(async () => {
  harness = await testStorage();
  await harness.storage.system.settings.create('data_key', VERSION_1.data_key);
  await harness.storage.system.settings.create(SETTINGS_KEY, VERSION_1.settings);
});
afterAll(() => harness.close());

describe('a row the release before wrote', () => {
  test("opens with Google's client as Google's entry", async () => {
    const { settings } = await loaded(await settingsWith());
    expect(settings.connectors).toEqual({ google: GOOGLE });
    expect(settings.servicesOff).toEqual(['google_docs']);
  });

  test('is kept as it is by a server without Google, which then writes around it', async () => {
    const without = await settingsWith(defaultConnectors().slice(1));
    const before = await loaded(without);
    expect(before.settings.connectors).toEqual({});
    await without.update(before, (current) => ({ ...current, serverName: 'Acme' }));
    const row = JSON.parse((await without.raw())!) as Record<string, unknown>;
    expect(row.version).toBe(1);
    expect(row.google).toEqual(JSON.parse(VERSION_1.settings).google);
    expect((await loaded(await settingsWith())).settings.connectors).toEqual({ google: GOOGLE });
  });

  test('gets connector entries at the next change, Google still where the release before reads it', async () => {
    const settings = await settingsWith();
    await settings.update(await loaded(settings), (current) => ({
      ...current,
      serverName: 'Acme Inc',
    }));
    const raw = (await settings.raw())!;
    const row = JSON.parse(raw) as {
      version: number;
      google?: unknown;
      connectors: Record<string, { settings: Record<string, unknown>; project?: string }>;
    };
    expect(row.version).toBe(1);
    expect(row.connectors.google).toMatchObject({
      settings: {
        clientId: '123-abc.apps.googleusercontent.com',
        authorizeUrl: 'https://consent.example.com/authorize',
      },
      project: 'embassy-family1',
    });
    expect(raw).not.toContain('google-secret');
    expect(row.connectors.google!.settings.clientSecret).not.toBe(
      JSON.parse(VERSION_1.settings).google.clientSecret,
    );
    // The release before's own field, in its shape, its secret sealed its way.
    expect(row.google).toMatchObject({
      clientId: '123-abc.apps.googleusercontent.com',
      project: 'embassy-family1',
      authorizeUrl: 'https://consent.example.com/authorize',
    });
    const secret = (row.google as { clientSecret: string }).clientSecret;
    expect(await (await vault()).open(secret, 'settings/google')).toBe('google-secret');
    const reopened = await settings.open(raw);
    expect(reopened.connectors).toEqual({ google: GOOGLE });
    expect(reopened.serverName).toBe('Acme Inc');
  });

  test("a connector's entry the server has no plugin for is kept, sealed", async () => {
    const without = await settingsWith(defaultConnectors().slice(1));
    const before = await loaded(without);
    await without.update(before, (current) => ({ ...current, serverName: 'Acme' }));
    const row = JSON.parse((await without.raw())!) as { connectors: Record<string, unknown> };
    expect(row.connectors.google).toEqual(
      (JSON.parse(before.raw) as { connectors: Record<string, unknown> }).connectors.google,
    );
    expect((await loaded(await settingsWith())).settings.connectors).toEqual({ google: GOOGLE });
  });
});

describe('the release before', () => {
  test('reads a row this release writes, Google’s client included', async () => {
    const settings = await settingsWith();
    const raw = (await settings.raw())!;
    const parsed = previousStored.safeParse(JSON.parse(raw));
    expect(parsed.success).toBe(true);
    const google = parsed.data!.google!;
    expect(google.clientId).toBe('123-abc.apps.googleusercontent.com');
    expect(await (await vault()).open(google.clientSecret, 'settings/google')).toBe(
      'google-secret',
    );
    // It strips the field it does not know rather than refusing the row.
    expect(parsed.data).not.toHaveProperty('connectors');
  });

  test('rewriting the row drops the entries, and this release reads Google again', async () => {
    const settings = await settingsWith();
    const before = (await settings.raw())!;
    // What the release before writes back: what its schema kept.
    const rewritten = JSON.stringify(previousStored.parse(JSON.parse(before)));
    expect(await harness.storage.system.settings.swap(SETTINGS_KEY, before, rewritten)).toBe(true);
    expect((await loaded(settings)).settings.connectors).toEqual({ google: GOOGLE });
  });
});
