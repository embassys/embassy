import { describe, expect, test } from 'vite-plus/test';
import { importApi, sha256, type ApiSpec } from '../src/index.ts';
import { todoistDocument, todoistFile } from './helpers.ts';

const bytes = (value: unknown) =>
  new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

/** A spec for `document` pinned to its bytes, keeping `operations`. */
async function pinned(
  document: unknown,
  operations: string[],
): Promise<[ApiSpec, Uint8Array<ArrayBuffer>]> {
  const data = bytes(document);
  return [{ openapi: 'doc.json', sha256: await sha256(data), operations }, data];
}

const small = {
  openapi: '3.0.3',
  servers: [{ url: 'https://api.example.com/v2/' }],
  paths: {
    '/items/{item_id}': {
      parameters: [{ name: 'item_id', in: 'path', schema: { type: 'string' } }],
      get: {
        operationId: 'getItem',
        parameters: [{ name: 'fields', in: 'query', required: true, schema: { type: 'string' } }],
        security: [{ oauth: ['items.read'] }],
        responses: {
          '200': {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
          },
        },
      },
      put: {
        operationId: 'putItem',
        servers: [{ url: 'https://write.example.com' }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
        },
        responses: { '200': { description: 'ok' } },
      },
    },
  },
  components: {
    schemas: {
      Item: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          children: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
        },
      },
    },
  },
};

describe('importing an OpenAPI document', () => {
  test('keeps only the listed operations of the Todoist document', async () => {
    const spec = todoistFile().apis.todoist!;
    const { api, problems } = await importApi('todoist', spec, todoistDocument);
    expect(problems).toEqual([]);
    expect([...api!.operations.keys()].sort()).toEqual([...spec.operations].sort());
    const list = api!.operations.get('get_tasks_api_v1_tasks_get')!;
    expect(list).toMatchObject({
      method: 'GET',
      path: '/api/v1/tasks',
      server: 'https://api.todoist.com',
      readOnly: true,
    });
    expect(list.parameters.map((p) => p.name)).toContain('cursor');
    expect(api!.operations.get('create_task_api_v1_tasks_post')!.body?.required).toBe(true);
  });

  test('refuses a document that is not the one pinned', async () => {
    const spec = { ...todoistFile().apis.todoist!, sha256: '0'.repeat(64) };
    const { problems } = await importApi('todoist', spec, todoistDocument);
    expect(problems).toEqual([
      {
        path: '/apis/todoist/sha256',
        message: expect.stringMatching(
          /^does not match the document, whose SHA-256 is [0-9a-f]{64}$/,
        ),
      },
    ]);
  });

  test('resolves references, merges path parameters and takes an operation’s own server', async () => {
    const [spec, data] = await pinned(small, ['getItem', 'putItem']);
    const { api } = await importApi('example', spec, data);
    const get = api!.operations.get('getItem')!;
    expect(get.server).toBe('https://api.example.com/v2');
    expect(get.parameters.map((p) => [p.name, p.in, p.required])).toEqual([
      ['item_id', 'path', true],
      ['fields', 'query', true],
    ]);
    expect(get.scopes).toEqual(['items.read']);
    // A recursive schema ends in an empty one rather than looping.
    expect(get.response).toMatchObject({ type: 'object', properties: { id: { type: 'string' } } });
    expect(get.response).toMatchObject({ properties: { children: { items: {} } } });
    const put = api!.operations.get('putItem')!;
    expect(put).toMatchObject({
      server: 'https://write.example.com',
      readOnly: false,
      method: 'PUT',
    });
    expect(put.body?.schema).toMatchObject({ type: 'object' });
  });

  test('reads a YAML document', async () => {
    const yaml = `openapi: 3.1.0\nservers: [{ url: 'https://api.example.com' }]\npaths:\n  /x:\n    get: { operationId: x }\n`;
    const [spec, data] = await pinned(yaml, ['x']);
    expect((await importApi('y', spec, data)).problems).toEqual([]);
  });

  test('names each operation it cannot keep', async () => {
    const insecure = { ...small, servers: [{ url: 'http://api.example.com' }] };
    const [spec, data] = await pinned(insecure, ['getItem', 'missing']);
    expect((await importApi('example', spec, data)).problems).toEqual([
      { path: '/apis/example/operations', message: 'getItem has no absolute https server' },
      { path: '/apis/example/operations', message: 'missing is not an operation in the document' },
    ]);
  });

  test('refuses a reference outside the document, and documents that are not OpenAPI 3', async () => {
    const external = structuredClone(small) as typeof small;
    (
      external.paths['/items/{item_id}'].get.responses['200'].content['application/json']
        .schema as { $ref: string }
    ).$ref = 'https://evil.example/schema.json';
    const [spec, data] = await pinned(external, ['getItem']);
    expect((await importApi('example', spec, data)).problems).toEqual([
      {
        path: '/apis/example/openapi',
        message: 'the reference https://evil.example/schema.json is not in the document',
      },
    ]);
    const [swagger, old] = await pinned({ swagger: '2.0' }, ['x']);
    expect((await importApi('old', swagger, old)).problems[0]?.message).toBe(
      'is not an OpenAPI 3.0 or 3.1 document',
    );
  });
});

test('a document whose references multiply past the limit is refused, not resolved', async () => {
  // Each level refers to the one below twice: 2^30 nodes once resolved, from a few lines.
  const schemas: Record<string, unknown> = { L0: { type: 'string' } };
  for (let i = 1; i <= 30; i++)
    schemas[`L${i}`] = {
      type: 'object',
      properties: {
        a: { $ref: `#/components/schemas/L${i - 1}` },
        b: { $ref: `#/components/schemas/L${i - 1}` },
      },
    };
  const bomb = {
    openapi: '3.1.0',
    servers: [{ url: 'https://api.example.com' }],
    paths: {
      '/x': {
        get: {
          operationId: 'x',
          responses: {
            '200': {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/L30' } } },
            },
          },
        },
      },
    },
    components: { schemas },
  };
  const data = new TextEncoder().encode(JSON.stringify(bomb));
  const { problems } = await importApi(
    'bomb',
    { openapi: 'x', sha256: await sha256(data), operations: ['x'] },
    data,
  );
  expect(problems).toEqual([
    { path: '/apis/bomb/operations', message: 'x is too large once its references are resolved' },
  ]);
});
