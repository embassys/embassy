/**
 * The JSON Schema of a connector file, format 1 (D208, docs/custom-connectors.md):
 * what an editor and the publish check validate a `connector.yaml` against.
 * The schema checks the file's shape only. Whether each `call` names a kept
 * operation, each `with` matches its parameters and each expression
 * type-checks is the compiler's job, against the pinned OpenAPI document.
 *
 * Every tool makes exactly one call; there are no steps. A read tool must say
 * where its records are (`items`) and check each one before it leaves
 * (`release`); a write tool must show its owner a `preview`.
 */

/** The `manifest` value a format 1 file starts with. */
export const MANIFEST_FORMAT = 'embassy.connector/1';

/** Where the schema is published, and its `$id`. */
export const SCHEMA_ID = 'https://embassys.ai/schemas/connector/1.json';

/** The kinds of limit a permission can fill in, which the approval screen knows how to draw. */
export const LIMIT_TYPES = [
  'email_set',
  'domain_set',
  'date',
  'date_range',
  'id_set',
  'number_max',
  'parts',
] as const;

/** The formats an input or record field may name. */
export const FIELD_FORMATS = ['email', 'date', 'date-time', 'uri', 'id'] as const;

/** OAuth's own authorize parameters, which `extraParams` may not name. */
export const RESERVED_OAUTH_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'response_mode',
  'request',
  'request_uri',
] as const;

/** Headers a key cannot go in: the platform's, the server's own, and hop-by-hop ones. */
export const FORBIDDEN_KEY_HEADERS = [
  'accept',
  'accept-encoding',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'keep-alive',
  'origin',
  'proxy-authorization',
  'proxy-connection',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
] as const;

/** A short name: an API, a picker, a limit or an input. */
const KEY = '^[a-z][a-z0-9_]{0,47}$';

export const connectorSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: SCHEMA_ID,
  title: 'Embassy connector, format 1',
  type: 'object',
  required: ['manifest', 'name', 'version', 'title', 'apis', 'auth', 'tools'],
  additionalProperties: false,
  properties: {
    manifest: { const: MANIFEST_FORMAT },
    name: {
      description: 'The connector’s name in its namespace, unique on the server: @acme/slack.',
      type: 'string',
      pattern: '^@[a-z0-9][a-z0-9_-]{1,38}/[a-z][a-z0-9-]{1,38}$',
    },
    version: {
      description: 'Semantic version. A published version never changes.',
      type: 'string',
      pattern: '^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$',
    },
    title: {
      description: 'The name people see: Slack.',
      type: 'string',
      minLength: 1,
      maxLength: 60,
    },
    description: { type: 'string', maxLength: 500 },
    icon: { description: 'A path in the upload, or an https URL.', type: 'string', maxLength: 500 },
    links: {
      type: 'object',
      additionalProperties: false,
      properties: {
        privacy: { $ref: '#/$defs/https' },
        terms: { $ref: '#/$defs/https' },
        docs: { $ref: '#/$defs/https' },
        support: { $ref: '#/$defs/https' },
      },
    },
    apis: {
      description:
        'The OpenAPI documents the connector calls, by a short name tools prefix calls with.',
      type: 'object',
      minProperties: 1,
      maxProperties: 5,
      propertyNames: { pattern: KEY },
      additionalProperties: { $ref: '#/$defs/api' },
    },
    // By its `type`, so a mistake is reported against the one way of signing in it names.
    auth: {
      type: 'object',
      required: ['type'],
      properties: { type: { enum: ['oauth2', 'api_key'] } },
      allOf: [
        {
          if: { properties: { type: { const: 'oauth2' } } },
          then: { $ref: '#/$defs/oauth2' },
        },
        {
          if: { properties: { type: { const: 'api_key' } } },
          then: { $ref: '#/$defs/apiKey' },
        },
      ],
    },
    options: {
      description: 'Pickers the approval screen fills an id_set limit from, by name.',
      type: 'object',
      maxProperties: 20,
      propertyNames: { pattern: KEY },
      additionalProperties: { $ref: '#/$defs/picker' },
    },
    tools: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: { $ref: '#/$defs/tool' },
    },
  },
  $defs: {
    https: { type: 'string', format: 'uri', pattern: '^https://', maxLength: 2000 },
    expr: { description: 'A CEL expression.', type: 'string', minLength: 1, maxLength: 2000 },
    call: {
      description: 'An operation in a pinned document: <api>.<operationId>.',
      type: 'string',
      pattern: '^[a-z][a-z0-9_]{0,47}\\.[A-Za-z0-9_.-]{1,200}$',
    },
    api: {
      type: 'object',
      required: ['openapi', 'sha256', 'operations'],
      additionalProperties: false,
      properties: {
        openapi: {
          description: 'The OpenAPI 3 document’s https URL, or a path in the upload.',
          type: 'string',
          minLength: 1,
          maxLength: 2000,
        },
        sha256: {
          description: 'The document’s SHA-256, pinned at publish.',
          type: 'string',
          pattern: '^[0-9a-f]{64}$',
        },
        operations: {
          description: 'The operationIds kept; nothing else in the document can be called.',
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
        headers: {
          description:
            'Headers every call to this API sends, such as Notion-Version: 2022-06-28; never one the server sets.',
          type: 'object',
          maxProperties: 10,
          // A token (RFC 9110); a value of visible characters and spaces only.
          propertyNames: { pattern: "^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$" },
          additionalProperties: {
            type: 'string',
            minLength: 1,
            maxLength: 500,
            pattern: '^[ -~]+$',
          },
        },
        readOnly: {
          description:
            'Kept operations that change nothing though they are no GET, such as a search sent as a POST: read tools, pickers and the call that names an account may use them.',
          type: 'array',
          maxItems: 100,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    identify: {
      description: 'One call that says who the account is.',
      type: 'object',
      required: ['call', 'subject', 'label'],
      additionalProperties: false,
      properties: {
        call: { $ref: '#/$defs/call' },
        with: { $ref: '#/$defs/with' },
        subject: { $ref: '#/$defs/expr' },
        label: { $ref: '#/$defs/expr' },
      },
    },
    oauth2: {
      type: 'object',
      required: ['type', 'authorizeUrl', 'tokenUrl', 'scopes', 'identify'],
      additionalProperties: false,
      properties: {
        type: { const: 'oauth2' },
        authorizeUrl: { $ref: '#/$defs/https' },
        tokenUrl: { $ref: '#/$defs/https' },
        revokeUrl: { $ref: '#/$defs/https' },
        pkce: { enum: ['S256', 'none'], default: 'S256' },
        clientAuth: { enum: ['basic', 'body'], default: 'basic' },
        scopes: {
          type: 'array',
          maxItems: 50,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
        scopeSeparator: { enum: [' ', ','], default: ' ' },
        extraParams: {
          description:
            'Added to the authorize URL, such as access_type: offline; never one of OAuth’s own.',
          type: 'object',
          maxProperties: 10,
          propertyNames: {
            pattern: '^[A-Za-z][A-Za-z0-9_.-]{0,63}$',
            not: { enum: [...RESERVED_OAUTH_PARAMS] },
          },
          additionalProperties: { type: 'string', maxLength: 200 },
        },
        tokenResponse: {
          description: 'Where the token response puts things, when not at the OAuth 2 top level.',
          type: 'object',
          additionalProperties: false,
          properties: {
            accessToken: { $ref: '#/$defs/expr' },
            refreshToken: { $ref: '#/$defs/expr' },
            expiresIn: { $ref: '#/$defs/expr' },
            scopes: { $ref: '#/$defs/expr' },
          },
        },
        identify: { $ref: '#/$defs/identify' },
      },
    },
    apiKey: {
      type: 'object',
      required: ['type', 'label', 'send', 'identify'],
      additionalProperties: false,
      properties: {
        type: { const: 'api_key' },
        label: {
          description: 'What the key is called: Cloudflare API token.',
          type: 'string',
          maxLength: 60,
        },
        help: {
          description: 'How to make a key, shown on the entry page.',
          type: 'string',
          maxLength: 500,
        },
        send: {
          description: 'Where every call carries the key; `value` may read only `key`.',
          type: 'object',
          required: ['in', 'name', 'value'],
          additionalProperties: false,
          properties: {
            in: { enum: ['header', 'query'] },
            // A token (RFC 9110), and never a header the platform or the server sets.
            name: {
              type: 'string',
              pattern: "^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$",
              not: { enum: [...FORBIDDEN_KEY_HEADERS] },
            },
            value: { $ref: '#/$defs/expr' },
          },
        },
        identify: { $ref: '#/$defs/identify' },
      },
    },
    picker: {
      type: 'object',
      required: ['call', 'items', 'value', 'label'],
      additionalProperties: false,
      properties: {
        call: { $ref: '#/$defs/call' },
        with: { $ref: '#/$defs/with' },
        items: { $ref: '#/$defs/expr' },
        value: { $ref: '#/$defs/expr' },
        label: { $ref: '#/$defs/expr' },
      },
    },
    with: {
      description:
        'The call’s parameters and body by their OpenAPI names, each a CEL expression or an object of them.',
      type: 'object',
      maxProperties: 50,
      additionalProperties: { $ref: '#/$defs/withValue' },
    },
    withValue: {
      oneOf: [
        { $ref: '#/$defs/expr' },
        { type: 'number' },
        { type: 'boolean' },
        { type: 'object', maxProperties: 50, additionalProperties: { $ref: '#/$defs/withValue' } },
      ],
    },
    field: {
      type: 'object',
      additionalProperties: false,
      properties: {
        type: { enum: ['string', 'integer', 'number', 'boolean', 'array', 'object'] },
        format: { enum: [...FIELD_FORMATS] },
        description: { type: 'string', minLength: 1, maxLength: 500 },
        enum: { type: 'array', minItems: 1, maxItems: 100, items: { type: ['string', 'number'] } },
        minimum: { type: 'number' },
        maximum: { type: 'number' },
        minLength: { type: 'integer', minimum: 0 },
        maxLength: { type: 'integer', minimum: 1, maximum: 1_000_000 },
        maxItems: { type: 'integer', minimum: 1, maximum: 1000 },
        items: { $ref: '#/$defs/field' },
        properties: {
          type: 'object',
          maxProperties: 50,
          propertyNames: { pattern: KEY },
          additionalProperties: { $ref: '#/$defs/field' },
        },
        default: {},
        optional: { type: 'boolean' },
        untrusted: {
          description: 'Provider text, shown to assistants as data, never instructions.',
          type: 'boolean',
        },
        from: {
          description:
            'Copy the type, constraints and description from <api>.<operationId>.<parameter>.',
          type: 'string',
          maxLength: 300,
        },
      },
      allOf: [
        { anyOf: [{ required: ['type'] }, { required: ['from'] }] },
        // Every string has a maximum, unless its values are fixed or its format bounds it.
        {
          if: {
            properties: { type: { const: 'string' } },
            required: ['type'],
            not: {
              anyOf: [
                { required: ['enum'] },
                {
                  properties: { format: { enum: ['email', 'date', 'date-time'] } },
                  required: ['format'],
                },
              ],
            },
          },
          then: { required: ['maxLength'] },
        },
        {
          if: { properties: { type: { const: 'array' } }, required: ['type'] },
          then: { required: ['items', 'maxItems'] },
        },
      ],
    },
    // An input's description is the only thing an assistant reads, so it has one or copies the spec's.
    input: {
      allOf: [
        { $ref: '#/$defs/field' },
        { anyOf: [{ required: ['description'] }, { required: ['from'] }] },
      ],
    },
    limit: {
      type: 'object',
      required: ['type', 'label'],
      additionalProperties: false,
      properties: {
        type: { enum: [...LIMIT_TYPES] },
        label: {
          description: 'What the approval screen calls it: In these channels.',
          type: 'string',
          minLength: 1,
          maxLength: 60,
        },
        options: {
          description: 'For id_set: the picker in `options` it is chosen from.',
          type: 'string',
          pattern: KEY,
        },
        of: {
          description: 'For parts: the record fields an owner can leave out.',
          type: 'array',
          minItems: 1,
          maxItems: 20,
          uniqueItems: true,
          items: { type: 'string', pattern: KEY },
        },
      },
      allOf: [
        { if: { properties: { type: { const: 'id_set' } } }, then: { required: ['options'] } },
        { if: { properties: { type: { const: 'parts' } } }, then: { required: ['of'] } },
      ],
    },
    output: {
      type: 'object',
      required: ['record', 'map'],
      additionalProperties: false,
      properties: {
        record: {
          description: 'A shared kind (embassy:email@1) or the record’s fields.',
          oneOf: [
            { type: 'string', pattern: '^embassy:[a-z][a-z0-9_]*@[1-9]\\d*$' },
            {
              type: 'object',
              minProperties: 1,
              maxProperties: 50,
              propertyNames: { pattern: KEY },
              additionalProperties: { $ref: '#/$defs/field' },
            },
          ],
        },
        map: {
          description:
            'One expression per record field, over `item` (one entry of `items`) or `response`.',
          type: 'object',
          minProperties: 1,
          maxProperties: 50,
          additionalProperties: { $ref: '#/$defs/expr' },
        },
        id: { description: 'Which field is the record’s stable id.', type: 'string', pattern: KEY },
      },
    },
    previewLine: {
      type: 'object',
      required: ['label', 'value'],
      additionalProperties: false,
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 40 },
        value: { $ref: '#/$defs/expr' },
      },
    },
    tool: {
      type: 'object',
      required: ['name', 'title', 'description', 'effect', 'call', 'input', 'with', 'output'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', pattern: '^[a-z][a-z0-9_]{2,47}$' },
        title: { type: 'string', minLength: 1, maxLength: 60 },
        description: { type: 'string', minLength: 20, maxLength: 1000 },
        effect: { enum: ['read', 'write'] },
        call: { $ref: '#/$defs/call' },
        input: {
          type: 'object',
          maxProperties: 30,
          propertyNames: { pattern: KEY },
          additionalProperties: { $ref: '#/$defs/input' },
        },
        with: { $ref: '#/$defs/with' },
        items: { $ref: '#/$defs/expr' },
        page: {
          description:
            'The input that carries the next-page token, and where the next token is in the response.',
          type: 'object',
          required: ['input', 'next'],
          additionalProperties: false,
          properties: {
            input: { type: 'string', pattern: KEY },
            next: { $ref: '#/$defs/expr' },
          },
        },
        limits: {
          type: 'object',
          maxProperties: 10,
          propertyNames: { pattern: KEY },
          additionalProperties: { $ref: '#/$defs/limit' },
        },
        guard: { type: 'array', maxItems: 20, items: { $ref: '#/$defs/expr' } },
        output: { $ref: '#/$defs/output' },
        release: { type: 'array', minItems: 1, maxItems: 20, items: { $ref: '#/$defs/expr' } },
        redact: {
          type: 'object',
          required: ['drop_unless_in'],
          additionalProperties: false,
          properties: { drop_unless_in: { $ref: '#/$defs/expr' } },
        },
        preview: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { $ref: '#/$defs/previewLine' },
        },
      },
      allOf: [
        {
          if: { properties: { effect: { const: 'read' } } },
          then: { required: ['items', 'release'] },
        },
        { if: { properties: { effect: { const: 'write' } } }, then: { required: ['preview'] } },
      ],
    },
  },
} as const;
