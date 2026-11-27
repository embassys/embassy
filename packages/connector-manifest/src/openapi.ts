/**
 * Imports one OpenAPI 3 document for a connector file: checks it is the
 * document the file pinned (its SHA-256), and keeps only the operations the
 * file lists, each with its server, parameters, JSON body and answer, its
 * local `$ref`s resolved. Nothing else in the document can be called.
 */
import { parse as parseYaml } from 'yaml';
import type { ApiSpec, Problem } from './types.ts';

/** The largest OpenAPI document imported, in bytes; Cloudflare's is about 28 MB. */
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;

/** A JSON Schema as the document gives it, its local references resolved. */
export type JsonSchema = Record<string, unknown>;

export interface Parameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required: boolean;
  description?: string;
  schema: JsonSchema;
}

export interface Operation {
  id: string;
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The path template, such as `/api/v1/tasks/{task_id}`. */
  path: string;
  /** The server it is called on: an https URL without a trailing slash. */
  server: string;
  parameters: Parameter[];
  /** Its JSON body, when it takes one. */
  body: { required: boolean; schema: JsonSchema } | null;
  /** Its successful JSON answer, when the document describes one. */
  response: JsonSchema | null;
  /** Whether calling it changes nothing: a GET or HEAD, or one the connector file says only reads. */
  readOnly: boolean;
  /** Headers every call sends, from the connector file. */
  headers?: Record<string, string>;
  /** The scopes its security requirements name. */
  scopes: string[];
  description?: string;
}

export interface ImportedApi {
  name: string;
  operations: ReadonlyMap<string, Operation>;
}

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The SHA-256 of `bytes`, in lowercase hex. */
export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Follows a local JSON Pointer (`#/components/schemas/Task`) in `document`. */
function at(document: Json, ref: string): unknown {
  let node: unknown = document;
  for (const raw of ref.slice(2).split('/')) {
    let key: string;
    try {
      key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      return undefined;
    }
    if (!isObject(node) && !Array.isArray(node)) return undefined;
    node = (node as Json)[key];
  }
  return node;
}

/** How deep references may nest while resolving. */
const MAX_REF_DEPTH = 64;

/** The most schema nodes a document's kept operations may resolve to together: one whose references multiply past it is refused. */
export const MAX_RESOLVED_NODES = 100_000;

interface Resolving {
  document: Json;
  /** References that point outside the document, or at nothing in it. */
  refused: Set<string>;
  /** Nodes left before the operation counts as too large. */
  left: number;
}

/**
 * `node` with every local `$ref` replaced by what it points at. A reference
 * back into itself (a recursive schema) becomes an empty schema, which takes
 * anything; one outside the document is refused. Resolving stops once
 * `MAX_RESOLVED_NODES` are made, so references that fan out cannot exhaust memory.
 */
function resolve(r: Resolving, node: unknown, stack: string[] = []): unknown {
  if (--r.left < 0) return {};
  if (Array.isArray(node)) return node.map((one) => resolve(r, one, stack));
  if (!isObject(node)) return node;
  const ref = node.$ref;
  if (typeof ref === 'string') {
    if (!ref.startsWith('#/')) {
      r.refused.add(ref);
      return {};
    }
    if (stack.includes(ref) || stack.length >= MAX_REF_DEPTH) return {};
    const target = at(r.document, ref);
    if (target === undefined) {
      r.refused.add(ref);
      return {};
    }
    return resolve(r, target, [...stack, ref]);
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, resolve(r, value, stack)]),
  );
}

/** The first server's URL, which must be an absolute https one. */
function serverOf(servers: unknown): string | null {
  if (!Array.isArray(servers) || !isObject(servers[0])) return null;
  const url = servers[0].url;
  if (typeof url !== 'string' || url.includes('{')) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.search || parsed.hash)
      return null;
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function jsonContent(content: unknown): JsonSchema | null {
  if (!isObject(content)) return null;
  for (const [type, media] of Object.entries(content))
    if (/^application\/(.+\+)?json\b/.test(type) && isObject(media))
      return isObject(media.schema) ? media.schema : {};
  return null;
}

function responseOf(responses: unknown): JsonSchema | null {
  if (!isObject(responses)) return null;
  for (const code of ['200', '201', '202', '2XX', 'default'])
    if (isObject(responses[code])) {
      const schema = jsonContent(responses[code].content);
      if (schema) return schema;
    }
  return null;
}

function scopesOf(security: unknown): string[] {
  if (!Array.isArray(security)) return [];
  const scopes = new Set<string>();
  for (const requirement of security)
    if (isObject(requirement))
      for (const list of Object.values(requirement))
        if (Array.isArray(list)) for (const s of list) if (typeof s === 'string') scopes.add(s);
  return [...scopes];
}

function parametersOf(list: unknown): Parameter[] {
  if (!Array.isArray(list)) return [];
  return list.filter(isObject).flatMap((p) => {
    if (
      typeof p.name !== 'string' ||
      !['path', 'query', 'header', 'cookie'].includes(p.in as string)
    )
      return [];
    return [
      {
        name: p.name,
        in: p.in as Parameter['in'],
        required: p.in === 'path' || p.required === true,
        ...(typeof p.description === 'string' ? { description: p.description } : {}),
        schema: isObject(p.schema) ? p.schema : {},
      },
    ];
  });
}

/** Reads the document as JSON, or as YAML when it is not JSON. */
function documentOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return parseYaml(text, { maxAliasCount: 100 });
  }
}

/**
 * The API a connector file's `apis.<name>` describes, from the document's
 * bytes as fetched or uploaded; or every reason it cannot be used. Problems
 * name places in the connector file (`/apis/<name>/...`).
 */
export async function importApi(
  name: string,
  spec: ApiSpec,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{ api: ImportedApi; problems: [] } | { api: null; problems: Problem[] }> {
  const where = `/apis/${name}`;
  const fail = (path: string, message: string) => ({
    api: null,
    problems: [{ path: `${where}${path}`, message }],
  });
  if (bytes.byteLength > MAX_DOCUMENT_BYTES)
    return fail('/openapi', `is larger than ${MAX_DOCUMENT_BYTES} bytes`);
  const digest = await sha256(bytes);
  if (digest !== spec.sha256)
    return fail('/sha256', `does not match the document, whose SHA-256 is ${digest}`);
  let document: unknown;
  try {
    document = documentOf(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return fail('/openapi', 'is neither JSON nor YAML');
  }
  if (
    !isObject(document) ||
    typeof document.openapi !== 'string' ||
    !/^3\.[01]\./.test(document.openapi)
  )
    return fail('/openapi', 'is not an OpenAPI 3.0 or 3.1 document');

  const problems: Problem[] = [];
  const found = new Map<string, Operation>();
  const wanted = new Set(spec.operations);
  const rootServer = serverOf(document.servers);
  const refused = new Set<string>();
  // One budget for the whole document, whatever number of operations it keeps.
  const resolving: Resolving = { document, refused, left: MAX_RESOLVED_NODES };
  for (const [path, rawItem] of Object.entries(isObject(document.paths) ? document.paths : {})) {
    if (!isObject(rawItem)) continue;
    for (const method of METHODS) {
      const raw = rawItem[method];
      if (!isObject(raw) || typeof raw.operationId !== 'string' || !wanted.has(raw.operationId))
        continue;
      const id = raw.operationId;
      if (found.has(id)) {
        problems.push({
          path: `${where}/operations`,
          message: `${id} names more than one operation in the document`,
        });
        continue;
      }
      const item = resolve(resolving, rawItem) as Json;
      if (resolving.left < 0) {
        problems.push({
          path: `${where}/operations`,
          message: `${id} is too large once its references are resolved`,
        });
        continue;
      }
      const operation = item[method] as Json;
      const server = serverOf(operation.servers) ?? serverOf(item.servers) ?? rootServer;
      if (!server) {
        problems.push({
          path: `${where}/operations`,
          message: `${id} has no absolute https server`,
        });
        continue;
      }
      // An operation's parameter replaces the path's of the same name and place.
      const parameters = new Map<string, Parameter>();
      for (const p of [...parametersOf(item.parameters), ...parametersOf(operation.parameters)])
        parameters.set(`${p.in}:${p.name}`, p);
      const body = isObject(operation.requestBody) ? operation.requestBody : null;
      const bodySchema = body ? jsonContent(body.content) : null;
      found.set(id, {
        id,
        method: method.toUpperCase() as Operation['method'],
        path,
        server,
        parameters: [...parameters.values()],
        body: bodySchema ? { required: body?.required === true, schema: bodySchema } : null,
        response: responseOf(operation.responses),
        readOnly: method === 'get' || method === 'head',
        scopes: scopesOf(operation.security ?? document.security),
        ...(typeof operation.description === 'string'
          ? { description: operation.description }
          : {}),
      });
    }
  }
  for (const id of spec.operations)
    if (!found.has(id) && !problems.some((p) => p.message.startsWith(`${id} `)))
      problems.push({
        path: `${where}/operations`,
        message: `${id} is not an operation in the document`,
      });
  for (const ref of refused)
    problems.push({
      path: `${where}/openapi`,
      message: `the reference ${ref} is not in the document`,
    });
  if (problems.length) return { api: null, problems };
  return { api: { name, operations: found }, problems: [] };
}

/** An imported API as JSON, to store with a published version: its operations only. */
export function apiToJson(api: ImportedApi): { name: string; operations: Operation[] } {
  return { name: api.name, operations: [...api.operations.values()] };
}

/** An imported API read back from `apiToJson`'s JSON. */
export function apiFromJson(json: { name: string; operations: Operation[] }): ImportedApi {
  return { name: json.name, operations: new Map(json.operations.map((o) => [o.id, o])) };
}
