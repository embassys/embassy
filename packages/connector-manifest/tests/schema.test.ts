import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, test } from 'vite-plus/test';
import { connectorSchema, MANIFEST_FORMAT, SCHEMA_ID } from '../src/index.ts';

const ajv = new Ajv2020({
  strictSchema: true,
  strictTypes: false,
  strictRequired: false,
  allErrors: true,
});
addFormats.default(ajv);
const validate = ajv.compile(connectorSchema);

/** Why `file` is refused, as `path: message` lines; empty when it is a valid connector file. */
function problems(file: unknown): string[] {
  if (validate(file)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || '/'}: ${e.message}`);
}

const SHA = 'f4a13c74ffc7'.padEnd(64, '0');

/** Slack messages: a read tool with limits, a picker and a next-page token, over OAuth 2. */
const slack = {
  manifest: MANIFEST_FORMAT,
  name: '@acme/slack',
  version: '1.2.0',
  title: 'Slack',
  links: { privacy: 'https://acme.example/privacy' },
  apis: {
    slack: {
      openapi: 'https://api.slack.example/openapi.json',
      sha256: SHA,
      operations: ['conversations.history', 'conversations.list', 'auth.test'],
    },
  },
  auth: {
    type: 'oauth2',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scopes: ['channels:history', 'channels:read'],
    tokenResponse: { accessToken: 'response.authed_user.access_token' },
    identify: {
      call: 'slack.auth.test',
      subject: "response.team_id + ':' + response.user_id",
      label: 'response.user',
    },
  },
  options: {
    channels: {
      call: 'slack.conversations.list',
      items: 'response.channels',
      value: 'item.id',
      label: "'#' + item.name",
    },
  },
  tools: [
    {
      name: 'read_messages',
      title: 'Read messages',
      description: 'Reads messages in one channel within a time range, newest first.',
      effect: 'read',
      call: 'slack.conversations.history',
      input: {
        channel: { type: 'string', format: 'id', maxLength: 40, description: "The channel's id" },
        from: { type: 'string', format: 'date-time', description: 'Earliest message time' },
        to: { type: 'string', format: 'date-time', description: 'Latest message time' },
        limit: { type: 'integer', maximum: 100, default: 25, description: 'How many messages' },
        cursor: {
          type: 'string',
          maxLength: 200,
          optional: true,
          description: 'The next page, from the last result',
        },
      },
      with: {
        channel: 'input.channel',
        oldest: 'epoch_s(input.from)',
        latest: 'epoch_s(input.to)',
        limit: 'input.limit',
        cursor: 'input.cursor',
      },
      items: 'response.messages',
      page: { input: 'cursor', next: 'response.response_metadata.next_cursor' },
      limits: {
        channels: { type: 'id_set', options: 'channels', label: 'In these channels' },
        window: { type: 'date_range', label: 'Between these dates' },
        fields: { type: 'parts', of: ['text'], label: 'What to share' },
      },
      guard: [
        'input.channel in limits.channels',
        'input.from >= limits.window.start && input.to <= limits.window.end',
      ],
      output: {
        record: {
          id: { type: 'string', maxLength: 40 },
          from: { type: 'string', maxLength: 40 },
          text: { type: 'string', maxLength: 40000, untrusted: true },
          sent_at: { type: 'string', format: 'date-time' },
        },
        map: { id: 'item.ts', from: 'item.user', text: 'item.text', sent_at: 'iso(item.ts)' },
        id: 'id',
      },
      release: ['record.sent_at >= limits.window.start && record.sent_at <= limits.window.end'],
      redact: { drop_unless_in: 'limits.fields' },
    },
  ],
};

/** Cloudflare: a write tool over an API key, with a nested body. */
const cloudflare = {
  manifest: MANIFEST_FORMAT,
  name: '@ops-tools/cloudflare',
  version: '1.0.0',
  title: 'Cloudflare',
  apis: {
    cloudflare: {
      openapi: 'https://raw.githubusercontent.com/cloudflare/api-schemas/abc/openapi.json',
      sha256: SHA,
      operations: ['zones-get', 'dns-records-for-a-zone-create-dns-record'],
    },
  },
  auth: {
    type: 'api_key',
    label: 'Cloudflare API token',
    help: 'Create a token with Zone, DNS, Edit on the zones you will approve.',
    send: { in: 'header', name: 'Authorization', value: "'Bearer ' + key" },
    identify: {
      call: 'cloudflare.zones-get',
      with: { per_page: 1 },
      subject: "'cloudflare'",
      label: "'Cloudflare'",
    },
  },
  options: {
    zones: {
      call: 'cloudflare.zones-get',
      items: 'response.result',
      value: 'item.id',
      label: 'item.name',
    },
  },
  tools: [
    {
      name: 'add_acme_record',
      title: 'Add the certificate check record',
      description:
        'Adds the _acme-challenge TXT record for one host, so a certificate authority can verify it.',
      effect: 'write',
      call: 'cloudflare.dns-records-for-a-zone-create-dns-record',
      input: {
        zone_id: { type: 'string', format: 'id', maxLength: 64, description: "The zone's id" },
        host: { type: 'string', maxLength: 253, description: 'The host being certified' },
        value: {
          type: 'string',
          maxLength: 255,
          description: 'The token from the certificate authority',
        },
      },
      limits: { zones: { type: 'id_set', options: 'zones', label: 'In these zones' } },
      guard: [
        "limits.zones.exists(z, z.value == input.zone_id && (input.host == z.label || input.host.endsWith('.' + z.label)))",
      ],
      preview: [{ label: 'Record', value: "'_acme-challenge.' + input.host + ' TXT'" }],
      with: {
        zone_id: 'input.zone_id',
        body: {
          type: "'TXT'",
          name: "'_acme-challenge.' + input.host",
          content: 'input.value',
          ttl: 60,
        },
      },
      output: {
        record: { record_id: { type: 'string', maxLength: 64 } },
        map: { record_id: 'response.result.id' },
      },
    },
  ],
};

/** A copy of `file` with `change` applied to it. */
function variant<T>(file: T, change: (copy: T) => void): T {
  const copy = structuredClone(file);
  change(copy);
  return copy;
}

const tool = (file: typeof slack | typeof cloudflare) => file.tools[0] as Record<string, unknown>;

describe('the connector file schema', () => {
  test('is published at its $id, format 1', () => {
    expect(connectorSchema.$id).toBe(SCHEMA_ID);
    expect(MANIFEST_FORMAT).toBe('embassy.connector/1');
  });

  test('takes a read tool over OAuth 2 and a write tool over an API key', () => {
    expect(problems(slack)).toEqual([]);
    expect(problems(cloudflare)).toEqual([]);
  });

  test('a tool makes one call: steps are not a field', () => {
    const chained = variant(slack, (f) => {
      const t = tool(f);
      delete t.call;
      t.steps = [{ id: 'list', call: 'slack.conversations.history' }];
    });
    expect(problems(chained)).toEqual(
      expect.arrayContaining([
        "/tools/0: must have required property 'call'",
        '/tools/0: must NOT have additional properties',
      ]),
    );
  });

  test('a read tool needs items and a release check; a write tool needs a preview', () => {
    expect(problems(variant(slack, (f) => void delete tool(f).release))).toContain(
      "/tools/0: must have required property 'release'",
    );
    expect(problems(variant(slack, (f) => void delete tool(f).items))).toContain(
      "/tools/0: must have required property 'items'",
    );
    expect(problems(variant(cloudflare, (f) => void delete tool(f).preview))).toContain(
      "/tools/0: must have required property 'preview'",
    );
  });

  test('every input has a description and every free string a maximum', () => {
    const vague = variant(slack, (f) => {
      (tool(f).input as Record<string, unknown>).channel = { type: 'string', maxLength: 40 };
    });
    expect(problems(vague)).toContain(
      "/tools/0/input/channel: must have required property 'description'",
    );
    const unbounded = variant(slack, (f) => {
      (tool(f).input as Record<string, unknown>).channel = {
        type: 'string',
        description: 'The channel',
      };
    });
    expect(problems(unbounded)).toContain(
      "/tools/0/input/channel: must have required property 'maxLength'",
    );
    const list = variant(slack, (f) => {
      (tool(f).input as Record<string, unknown>).channels = {
        type: 'array',
        items: { type: 'string', maxLength: 40 },
        description: 'Channels',
      };
    });
    expect(problems(list)).toContain(
      "/tools/0/input/channels: must have required property 'maxItems'",
    );
  });

  test('limits come from the fixed list, and an id_set names its picker', () => {
    const unknown = variant(slack, (f) => {
      (tool(f).limits as Record<string, unknown>).window = { type: 'regex', label: 'Matching' };
    });
    expect(problems(unknown)).toContain(
      '/tools/0/limits/window/type: must be equal to one of the allowed values',
    );
    const pickerless = variant(slack, (f) => {
      (tool(f).limits as Record<string, unknown>).channels = { type: 'id_set', label: 'Channels' };
    });
    expect(problems(pickerless)).toContain(
      "/tools/0/limits/channels: must have required property 'options'",
    );
  });

  test('a call is <api>.<operationId> (the compiler checks both exist), and every API is pinned by its SHA-256', () => {
    expect(problems(variant(slack, (f) => void (tool(f).call = 'history'))).length).toBeGreaterThan(
      0,
    );
    const unpinned = variant(slack, (f) => void (f.apis.slack.sha256 = 'latest'));
    expect(problems(unpinned)).toContain('/apis/slack/sha256: must match pattern "^[0-9a-f]{64}$"');
  });

  test('names are @namespace/connector, and sign-in is OAuth 2 or an API key only', () => {
    expect(problems(variant(slack, (f) => void (f.name = 'slack'))).length).toBeGreaterThan(0);
    const basic = variant(cloudflare, (f) => {
      (f.auth as Record<string, unknown>).type = 'basic';
    });
    expect(problems(basic).length).toBeGreaterThan(0);
    const insecure = variant(
      slack,
      (f) => void (f.auth.tokenUrl = 'http://slack.com/api/oauth.v2.access'),
    );
    expect(problems(insecure).length).toBeGreaterThan(0);
  });
});
