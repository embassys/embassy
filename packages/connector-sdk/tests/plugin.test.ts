import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import {
  defineConnector,
  defineConnectorPlugin,
  envName,
  isSecret,
  needsNoSettings,
  oauth2Auth,
  secret,
  settingsFields,
} from '../src/index.ts';

const settings = z.object({
  clientId: z.string(),
  clientSecret: secret(z.string().min(1)),
  token: secret(z.string()).optional(),
  authorizeUrl: z.url().optional(),
});

const connector = defineConnector({
  id: 'acme',
  displayName: 'Acme',
  kinds: ['calendar'],
  settings,
  auth: oauth2Auth<z.infer<typeof settings>>({
    authorizeUrl: 'https://acme.example/authorize',
    tokenUrl: 'https://acme.example/token',
    client: (s) => ({ id: s.clientId, secret: s.clientSecret }),
    scopes: () => [],
    identify: async () => ({ subject: 's', label: 'l' }),
  }),
  capabilities: [],
});

describe('a connector plugin', () => {
  test('marks secrets, through what wraps them', () => {
    expect(isSecret(settings.shape.clientSecret)).toBe(true);
    expect(isSecret(settings.shape.token)).toBe(true);
    expect(isSecret(settings.shape.clientId)).toBe(false);
  });

  test('names a field’s variable after its prefix', () => {
    expect(envName('authorizeUrl')).toBe('AUTHORIZE_URL');
    const plugin = defineConnectorPlugin({ connector, env: 'EMBASSY_ACME_' });
    expect(settingsFields(plugin).map((f) => [f.name, f.env, f.secret])).toEqual([
      ['clientId', 'EMBASSY_ACME_CLIENT_ID', false],
      ['clientSecret', 'EMBASSY_ACME_CLIENT_SECRET', true],
      ['token', 'EMBASSY_ACME_TOKEN', true],
      ['authorizeUrl', 'EMBASSY_ACME_AUTHORIZE_URL', false],
    ]);
    expect(needsNoSettings(plugin)).toBe(false);
  });

  test('refuses what cannot be right', () => {
    const guide = { intro: [], steps: [], afterwards: [] };
    expect(() =>
      defineConnectorPlugin({
        connector,
        setupGuide: { ...guide, fields: [{ name: 'nope', label: 'Nope' }] },
      }),
    ).toThrow("the guide's field nope is not one of its settings");
    expect(() => defineConnectorPlugin({ connector, env: 'acme' })).toThrow('env must be');
    expect(() =>
      defineConnectorPlugin({
        connector,
        clientContract: { services: { email: { slug: 'acme_email', name: 'Acme' } } },
      }),
    ).toThrow('names kind email');
    expect(() =>
      defineConnectorPlugin({
        connector: { ...connector, settings: z.string() as never },
      }),
    ).toThrow('its settings must be an object schema');
  });
});
