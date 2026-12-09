/**
 * Compiles a checked connector file and its imported APIs into the parts of a
 * connector definition (`@embassys/connector-sdk`): a capability per tool,
 * with zod schemas for its input and output, its approval and its `run`, and
 * a kind for each tool whose record is its own. What the schema cannot see is
 * checked here, each problem naming its place in the file:
 *
 * - every `call` names a kept operation, every `with` key one of its
 *   parameters (or `body`), and every required parameter is given;
 * - a read tool calls an operation that changes nothing;
 * - every expression parses and type-checks for where it stands, and names
 *   only inputs and limits the tool declares;
 * - every limit is used by a guard or a release check, and every record field
 *   is mapped.
 *
 * Signing in is compiled separately (M2); this gives what the core needs to
 * list and run the tools.
 */
import {
  ConnectorError,
  connectorHttp,
  defineKind,
  oauth2Auth,
  secret,
  standardKinds,
  type AccountIdentity,
  type ApiKeyConnectorAuth,
  type Capability,
  type ConnectorDefinition,
  type HttpClient,
  type OAuthConnectorAuth,
  type Kind,
  type KindId,
  type PreviewLine,
  type RunContext,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import { compileExpression, fieldsRead, type Compiled, type Place } from './cel.ts';
import { FORBIDDEN_KEY_HEADERS, RESERVED_OAUTH_PARAMS } from './schema.ts';
import type { ImportedApi, JsonSchema, Operation, Parameter } from './openapi.ts';
import { callOperation, runTool, sentValues } from './run.ts';
import type {
  ConnectorFile,
  Field,
  Identify,
  Problem,
  Tool,
  WithValue,
  WithValues,
} from './types.ts';

/** A `with` value compiled: an expression, a literal, or an object of them. */
export type CompiledWith =
  | { expression: Compiled }
  | { literal: number | boolean }
  | { object: Record<string, CompiledWith> };

/** One tool, ready to run. */
export interface CompiledTool {
  /** The action's ID, which assistants and the apps name it by: `@acme/slack.read_messages`. */
  action: string;
  tool: Tool;
  operation: Operation;
  record: z.ZodObject;
  guard: Compiled[];
  with: Record<string, CompiledWith>;
  items: Compiled | null;
  page: { input: string; next: Compiled } | null;
  map: Record<string, Compiled>;
  release: Compiled[];
  /** For `redact`: the expression giving the parts shared, and the fields each part names. */
  redact: { allowed: Compiled; fields: readonly string[] } | null;
  preview: { label: string; value: Compiled }[];
}

/** A connector file compiled: everything of its definition but its settings and sign-in. */
export interface CompiledConnector {
  /** The connector's ID, its name in the file: `@acme/slack`. */
  id: string;
  displayName: string;
  version: string;
  kinds: KindId[];
  defines: Kind[];
  capabilities: Capability<unknown>[];
  tools: CompiledTool[];
  /** The pickers an approval screen fills `id_set` limits from, by name. */
  pickers: Record<string, CompiledPicker>;
  /** The connector as the server registers it: its settings (an OAuth client, or none) and how its accounts sign in. */
  definition: ConnectorDefinition<CustomSettings>;
}

/** A picker, ready to run on an account: its one call, where its choices are, and each choice's value and label. */
export interface CompiledPicker {
  operation: Operation;
  with: Record<string, CompiledWith>;
  items: Compiled;
  value: Compiled;
  label: Compiled;
}

/**
 * What a server's admin, or the connector's developer, gives a custom
 * connector: the provider app's OAuth client, or nothing for an API key one.
 */
export type CustomSettings = { clientId: string; clientSecret: string } | Record<string, never>;

/** An OAuth connector's settings: its provider app's client, the secret sealed. */
export const oauthClientSettings = z.object({
  clientId: z.string().trim().min(1).max(500),
  clientSecret: secret(z.string().min(1).max(4000)),
});

/** What the call that names an account returns: a stable ID and a label, both text. */
const identity = z.object({ subject: z.string().min(1).max(500), label: z.string().max(500) });

/** The server's own MCP tools, which no custom tool may be named as. */
export const RESERVED_TOOL_NAMES = [
  'find_actions',
  'get_action',
  'run_action',
  'get_record_details',
  'get_attachment_download',
  'download_attachment',
  'upload_attachment',
  'list_grants',
  'revoke_grant',
] as const;

/** The arguments every MCP tool adds, which a tool's own inputs may not take. */
const RESERVED_INPUTS = new Set(['account', 'target', 'purpose', 'cursor_token']);
/** Headers a tool may not set: the server's to send. */
const RESERVED_HEADERS = new Set(['authorization', 'cookie', 'host', 'proxy-authorization']);

/** `@acme/slack` as a name's safe form: `acme_slack`. */
const slugOf = (name: string) => name.slice(1).replace(/[/-]/g, '_');

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** A field's zod schema. Inputs are optional or defaulted as written; record fields are nullable. */
function zodOf(field: Field, role: 'input' | 'record'): z.ZodType {
  let schema: z.ZodType;
  switch (field.type) {
    case 'integer':
    case 'number': {
      if (field.enum)
        schema = z.literal(field.enum.filter((v): v is number => typeof v === 'number'));
      else {
        let number = field.type === 'integer' ? z.int() : z.number();
        if (field.minimum !== undefined) number = number.min(field.minimum);
        if (field.maximum !== undefined) number = number.max(field.maximum);
        schema = number;
      }
      break;
    }
    case 'boolean':
      schema = z.boolean();
      break;
    case 'array': {
      let array = z.array(
        field.items ? zodOf(field.items, role === 'record' ? 'record' : 'input') : z.unknown(),
      );
      if (field.maxItems !== undefined) array = array.max(field.maxItems);
      schema = array;
      break;
    }
    case 'object':
      schema = z.object(
        Object.fromEntries(
          Object.entries(field.properties ?? {}).map(([k, f]) => [k, zodOf(f, role)]),
        ),
      );
      break;
    default: {
      if (field.enum) {
        schema = z.enum(field.enum.map(String) as [string, ...string[]]);
        break;
      }
      let text =
        field.format === 'email'
          ? z.email()
          : field.format === 'date'
            ? z.iso.date()
            : field.format === 'date-time'
              ? z.iso.datetime({ offset: true })
              : field.format === 'uri'
                ? z.url()
                : z.string();
      if (field.minLength !== undefined) text = text.min(field.minLength);
      if (field.maxLength !== undefined) text = text.max(field.maxLength);
      schema = text;
    }
  }
  if (field.description) schema = schema.describe(field.description);
  if (role === 'record') return schema.nullable();
  if (field.default !== undefined) return schema.default(field.default as never);
  return field.optional ? schema.optional() : schema;
}

/** The field a JSON Schema in the document describes, for `from`; only what an input can be. */
function fieldOfSchema(schema: JsonSchema): Field {
  const variants = Array.isArray(schema.anyOf) ? (schema.anyOf as JsonSchema[]) : [schema];
  const one = variants.find((v) => v.type !== 'null') ?? {};
  const type = one.type;
  const field: Field = {
    type:
      type === 'integer' || type === 'number' || type === 'boolean' || type === 'array'
        ? type
        : 'string',
  };
  const description = schema.description ?? one.description;
  if (typeof description === 'string') field.description = description.slice(0, 500);
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'maxItems'] as const)
    if (typeof one[key] === 'number') field[key] = one[key];
  if (Array.isArray(one.enum)) field.enum = one.enum as (string | number)[];
  return field;
}

interface Context {
  file: ConnectorFile;
  apis: Record<string, ImportedApi>;
  problems: Problem[];
}

/** The operation `<api>.<operationId>` names, or a problem at `path`. */
function operationOf(ctx: Context, call: string, path: string): Operation | null {
  const dot = call.indexOf('.');
  const api = ctx.apis[call.slice(0, dot)];
  if (!ctx.file.apis[call.slice(0, dot)] || !api) {
    ctx.problems.push({ path, message: `${call.slice(0, dot)} is not one of the file's apis` });
    return null;
  }
  const operation = api.operations.get(call.slice(dot + 1));
  if (!operation) {
    ctx.problems.push({
      path,
      message: `${call.slice(dot + 1)} is not an operation ${call.slice(0, dot)} keeps`,
    });
    return null;
  }
  return operation;
}

function expression(ctx: Context, source: string, place: Place, path: string): Compiled | null {
  const compiled = compileExpression(source, place);
  if (!compiled.run) {
    ctx.problems.push({ path, message: compiled.problem });
    return null;
  }
  return compiled.run;
}

function compileWith(ctx: Context, values: WithValues, path: string): Record<string, CompiledWith> {
  const out: Record<string, CompiledWith> = {};
  const one = (value: WithValue, at: string): CompiledWith | null => {
    if (typeof value === 'string') {
      const run = expression(ctx, value, 'with', at);
      return run ? { expression: run } : null;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return { literal: value };
    const object: Record<string, CompiledWith> = {};
    for (const [k, v] of Object.entries(value)) {
      const compiled = one(v, `${at}/${k}`);
      if (compiled) object[k] = compiled;
    }
    return { object };
  };
  for (const [key, value] of Object.entries(values)) {
    const compiled = one(value, `${path}/${key}`);
    if (compiled) out[key] = compiled;
  }
  return out;
}

/** Every string expression in a `with`, for the names it reads. */
function withExpressions(values: WithValues): string[] {
  return Object.values(values).flatMap((v) =>
    typeof v === 'string' ? [v] : typeof v === 'object' ? withExpressions(v) : [],
  );
}

/** Whether a parameter is a header the API's every call sends (`apis.<name>.headers`). */
const sentAlways = (operation: Operation, parameter: Parameter) =>
  parameter.in === 'header' &&
  Object.keys(operation.headers ?? {}).some(
    (name) => name.toLowerCase() === parameter.name.toLowerCase(),
  );

/**
 * The imported APIs as the file marks them: the operations it says only read
 * (`readOnly`), and the headers every call sends (`headers`), each checked.
 */
function marked(ctx: Context, apis: Record<string, ImportedApi>): Record<string, ImportedApi> {
  const out: Record<string, ImportedApi> = {};
  for (const [name, api] of Object.entries(apis)) {
    const spec = ctx.file.apis[name];
    if (!spec) {
      out[name] = api;
      continue;
    }
    const headers = spec.headers ?? {};
    for (const header of Object.keys(headers))
      if (
        RESERVED_HEADERS.has(header.toLowerCase()) ||
        (FORBIDDEN_KEY_HEADERS as readonly string[]).includes(header.toLowerCase())
      )
        ctx.problems.push({
          path: `/apis/${name}/headers/${header}`,
          message: 'is a header only the server sets',
        });
    const readOnly = new Set(spec.readOnly ?? []);
    for (const id of readOnly)
      if (!spec.operations.includes(id))
        ctx.problems.push({
          path: `/apis/${name}/readOnly`,
          message: `${id} is not an operation ${name} keeps`,
        });
    const operations = new Map<string, Operation>();
    for (const [id, operation] of api.operations)
      operations.set(id, {
        ...operation,
        readOnly: operation.readOnly || readOnly.has(id),
        ...(Object.keys(headers).length ? { headers } : {}),
      });
    out[name] = { name: api.name, operations };
  }
  return out;
}

/** Checks a `with` against the operation: known parameters, the body, and every required one given. */
function checkParameters(ctx: Context, values: WithValues, operation: Operation, path: string) {
  const byName = new Map(operation.parameters.map((p) => [p.name, p]));
  for (const key of Object.keys(values)) {
    if (key === 'body') {
      if (!operation.body)
        ctx.problems.push({ path: `${path}/body`, message: `${operation.id} takes no JSON body` });
      continue;
    }
    const parameter = byName.get(key);
    if (!parameter) {
      ctx.problems.push({
        path: `${path}/${key}`,
        message: `is not a parameter of ${operation.id}`,
      });
      continue;
    }
    if (parameter.in === 'cookie')
      ctx.problems.push({
        path: `${path}/${key}`,
        message: 'is a cookie, which a tool cannot set',
      });
    if (parameter.in === 'header' && RESERVED_HEADERS.has(parameter.name.toLowerCase()))
      ctx.problems.push({ path: `${path}/${key}`, message: 'is a header only the server sets' });
    if (sentAlways(operation, parameter))
      ctx.problems.push({
        path: `${path}/${key}`,
        message: `is a header every call to the API sends already`,
      });
    if (operation.parameters.filter((p) => p.name === key).length > 1)
      ctx.problems.push({
        path: `${path}/${key}`,
        message: `names more than one parameter of ${operation.id}`,
      });
  }
  for (const parameter of operation.parameters)
    if (parameter.required && !(parameter.name in values) && !sentAlways(operation, parameter))
      ctx.problems.push({
        path,
        message: `misses ${parameter.name}, which ${operation.id} requires`,
      });
  if (operation.body?.required && !('body' in values))
    ctx.problems.push({ path, message: `misses body, which ${operation.id} requires` });
}

/** The input with each `from` filled in from the parameter it names. */
function inputFields(ctx: Context, tool: Tool, path: string): Record<string, Field> {
  const out: Record<string, Field> = {};
  for (const [name, field] of Object.entries(tool.input)) {
    if (RESERVED_INPUTS.has(name)) {
      ctx.problems.push({ path: `${path}/${name}`, message: 'is a name every tool already takes' });
      continue;
    }
    if (!field.from) {
      out[name] = field;
      continue;
    }
    const parts = field.from.split('.');
    const parameterName = parts.pop()!;
    const operation = operationOf(ctx, parts.join('.'), `${path}/${name}/from`);
    const parameter: Parameter | undefined = operation?.parameters.find(
      (p) => p.name === parameterName,
    );
    if (operation && !parameter) {
      ctx.problems.push({
        path: `${path}/${name}/from`,
        message: `${parameterName} is not a parameter of ${operation.id}`,
      });
      continue;
    }
    if (!parameter) continue;
    const inherited = fieldOfSchema(parameter.schema);
    const { from: _from, ...own } = field;
    const merged: Field = { ...inherited, ...own };
    if (!merged.description && parameter.description)
      merged.description = parameter.description.slice(0, 500);
    if (!merged.description)
      ctx.problems.push({
        path: `${path}/${name}`,
        message: 'has no description, and the spec gives none',
      });
    if (
      merged.type === 'string' &&
      !merged.enum &&
      merged.maxLength === undefined &&
      !merged.format
    )
      ctx.problems.push({
        path: `${path}/${name}`,
        message: 'needs a maxLength: the spec gives none',
      });
    out[name] = merged;
  }
  return out;
}

/** The kind a tool's records are: a shared one by `embassy:<id>@1`, or its own. */
function kindOf(ctx: Context, tool: Tool, path: string): { kind: Kind; own: boolean } | null {
  const record = tool.output.record;
  if (typeof record === 'string') {
    const [, id, version] = /^embassy:([a-z_]+)@(\d+)$/.exec(record) ?? [];
    const kind = standardKinds.find((k) => k.id === id);
    if (!kind || version !== '1') {
      ctx.problems.push({ path: `${path}/record`, message: `${record} is not a shared kind` });
      return null;
    }
    return { kind, own: false };
  }
  const shape = Object.fromEntries(Object.entries(record).map(([k, f]) => [k, zodOf(f, 'record')]));
  return {
    kind: defineKind({
      id: `${slugOf(ctx.file.name)}_${tool.name}`,
      label: tool.title,
      record: z.object(shape),
    }),
    own: true,
  };
}

function compileTool(
  ctx: Context,
  tool: Tool,
  index: number,
): { compiled: CompiledTool; kind: Kind; own: boolean } | null {
  const path = `/tools/${index}`;
  const before = ctx.problems.length;
  const operation = operationOf(ctx, tool.call, `${path}/call`);
  if (operation) {
    if (tool.effect === 'read' && !operation.readOnly)
      ctx.problems.push({
        path: `${path}/call`,
        message: `${operation.id} is a ${operation.method}, which may change data; a read tool calls a GET`,
      });
    checkParameters(ctx, tool.with, operation, `${path}/with`);
  }
  const fields = inputFields(ctx, tool, `${path}/input`);
  const limits = tool.limits ?? {};
  for (const [name, limit] of Object.entries(limits))
    if (limit.type === 'id_set' && limit.options && !ctx.file.options?.[limit.options])
      ctx.problems.push({
        path: `${path}/limits/${name}/options`,
        message: `${limit.options} is not one of the file's options`,
      });

  // Names each expression reads: only declared inputs and limits.
  const reads = (sources: string[], at: string) => {
    for (const source of sources) {
      for (const name of fieldsRead(source, 'input'))
        if (!(name in tool.input))
          ctx.problems.push({ path: at, message: `input.${name} is not an input of the tool` });
      for (const name of fieldsRead(source, 'limits'))
        if (!(name in limits))
          ctx.problems.push({ path: at, message: `limits.${name} is not a limit of the tool` });
    }
  };
  reads(tool.guard ?? [], `${path}/guard`);
  reads(withExpressions(tool.with), `${path}/with`);
  reads(tool.release ?? [], `${path}/release`);
  reads(
    (tool.preview ?? []).map((l) => l.value),
    `${path}/preview`,
  );
  reads(Object.values(tool.output.map), `${path}/output/map`);
  const checks = [
    ...(tool.guard ?? []),
    ...(tool.release ?? []),
    ...(tool.redact ? [tool.redact.drop_unless_in] : []),
  ];
  for (const name of Object.keys(limits))
    if (!checks.some((source) => fieldsRead(source, 'limits').includes(name)))
      ctx.problems.push({
        path: `${path}/limits/${name}`,
        message: 'is used by no guard or release check',
      });

  if (tool.page) {
    const input = tool.input[tool.page.input];
    if (!input)
      ctx.problems.push({
        path: `${path}/page/input`,
        message: `${tool.page.input} is not an input of the tool`,
      });
    else if (!input.optional && input.default === undefined)
      ctx.problems.push({
        path: `${path}/page/input`,
        message: 'must be optional: the first page has no token',
      });
  }

  const kind = kindOf(ctx, tool, `${path}/output`);
  if (kind) {
    const recordFields = Object.keys(kind.kind.record.shape);
    for (const field of recordFields)
      if (!(field in tool.output.map))
        ctx.problems.push({
          path: `${path}/output/map`,
          message: `misses ${field}, a field of the record`,
        });
    for (const field of Object.keys(tool.output.map))
      if (!recordFields.includes(field))
        ctx.problems.push({
          path: `${path}/output/map/${field}`,
          message: 'is not a field of the record',
        });
    if (tool.output.id && !recordFields.includes(tool.output.id))
      ctx.problems.push({ path: `${path}/output/id`, message: 'is not a field of the record' });
  }
  let redact: CompiledTool['redact'] = null;
  if (tool.redact) {
    const parts = Object.values(limits).find((l) => l.type === 'parts');
    if (!parts?.of)
      ctx.problems.push({
        path: `${path}/redact`,
        message: 'needs a parts limit naming the fields',
      });
    const allowed = expression(
      ctx,
      tool.redact.drop_unless_in,
      'release',
      `${path}/redact/drop_unless_in`,
    );
    if (allowed && parts?.of) redact = { allowed, fields: parts.of };
  }

  const guard = (tool.guard ?? []).map((g, i) => expression(ctx, g, 'guard', `${path}/guard/${i}`));
  const release = (tool.release ?? []).map((r, i) =>
    expression(ctx, r, 'release', `${path}/release/${i}`),
  );
  const map = Object.fromEntries(
    Object.entries(tool.output.map).map(([field, source]) => [
      field,
      expression(ctx, source, 'map', `${path}/output/map/${field}`),
    ]),
  );
  const items = tool.items ? expression(ctx, tool.items, 'items', `${path}/items`) : null;
  const next = tool.page ? expression(ctx, tool.page.next, 'page', `${path}/page/next`) : null;
  const preview = (tool.preview ?? []).map((line, i) => ({
    label: line.label,
    value: expression(ctx, line.value, 'preview', `${path}/preview/${i}/value`),
  }));
  const withValues = compileWith(ctx, tool.with, `${path}/with`);

  if (ctx.problems.length > before || !operation || !kind) return null;
  return {
    kind: kind.kind,
    own: kind.own,
    compiled: {
      action: `${ctx.file.name}.${tool.name}`,
      tool: { ...tool, input: fields },
      operation,
      record: kind.kind.record,
      guard: guard as Compiled[],
      with: withValues,
      items,
      page: tool.page && next ? { input: tool.page.input, next } : null,
      map: map as Record<string, Compiled>,
      release: release as Compiled[],
      redact,
      preview: preview as { label: string; value: Compiled }[],
    },
  };
}

/** The call that names an account, compiled: run with the account's credential, it gives its identity. */
function compileIdentify(ctx: Context, identify: Identify, path: string) {
  const operation = operationOf(ctx, identify.call, `${path}/call`);
  if (operation && !operation.readOnly)
    ctx.problems.push({
      path: `${path}/call`,
      message: `${operation.id} may change data; naming an account calls a GET`,
    });
  if (operation) checkParameters(ctx, identify.with ?? {}, operation, `${path}/with`);
  const withValues = compileWith(ctx, identify.with ?? {}, `${path}/with`);
  const subject = expression(ctx, identify.subject, 'identify', `${path}/subject`);
  const label = expression(ctx, identify.label, 'identify', `${path}/label`);
  if (!operation || !subject || !label) return null;
  return async (http: HttpClient): Promise<AccountIdentity> => {
    const response = await callOperation(http, operation, withValues, {}, 'identify');
    let named: { subject: unknown; label: unknown };
    try {
      named = { subject: subject({ response }), label: label({ response }) };
    } catch (error) {
      throw new ConnectorError('invalid_response', `identify: ${(error as Error).message}`);
    }
    const parsed = identity.safeParse(named);
    if (!parsed.success)
      throw new ConnectorError('invalid_response', 'identify: subject and label must be text');
    return parsed.data;
  };
}

/** How the file's accounts sign in, as the SDK's OAuth 2 flow or API key, or null with its problems added. */
function compileAuth(
  ctx: Context,
): OAuthConnectorAuth<CustomSettings> | ApiKeyConnectorAuth | null {
  const { auth } = ctx.file;
  const identify = compileIdentify(ctx, auth.identify, '/auth/identify');
  if (auth.type === 'api_key') {
    const format = expression(ctx, auth.send.value, 'send', '/auth/send/value');
    // The schema refuses these by their exact spelling; a header's name is any case.
    if (
      auth.send.in === 'header' &&
      (FORBIDDEN_KEY_HEADERS as readonly string[]).includes(auth.send.name.toLowerCase())
    )
      ctx.problems.push({ path: '/auth/send/name', message: 'is a header a key cannot go in' });
    // Nor one an API sends on every call, which would carry something else in the key's place.
    for (const [name, api] of Object.entries(ctx.file.apis))
      if (
        auth.send.in === 'header' &&
        Object.keys(api.headers ?? {}).some((h) => h.toLowerCase() === auth.send.name.toLowerCase())
      )
        ctx.problems.push({
          path: `/apis/${name}/headers/${auth.send.name}`,
          message: 'is the header the key goes in',
        });
    if (!identify || !format) return null;
    const placement = {
      in: auth.send.in,
      name: auth.send.name,
      format: (key: string) => String(format({ key })),
    };
    return {
      type: 'api_key',
      label: auth.label,
      ...(auth.help ? { help: auth.help } : {}),
      placement,
      identify: ({ key }, fetch) => identify(connectorHttp({ fetch }).withKey(key, placement)),
    };
  }
  const read = auth.tokenResponse;
  const fields = read
    ? Object.fromEntries(
        (['accessToken', 'refreshToken', 'expiresIn', 'scopes'] as const).flatMap((name) => {
          const source = read[name];
          if (!source) return [];
          const run = expression(ctx, source, 'identify', `/auth/tokenResponse/${name}`);
          return run ? [[name, run] as const] : [];
        }),
      )
    : null;
  if (!identify) return null;
  for (const name of Object.keys(auth.extraParams ?? {}))
    if ((RESERVED_OAUTH_PARAMS as readonly string[]).includes(name.toLowerCase()))
      ctx.problems.push({
        path: `/auth/extraParams/${name}`,
        message: 'is one of OAuth’s own parameters',
      });
  const separator = auth.scopeSeparator ?? ' ';
  return oauth2Auth<CustomSettings>({
    authorizeUrl: auth.authorizeUrl,
    tokenUrl: auth.tokenUrl,
    ...(auth.revokeUrl ? { revokeUrl: auth.revokeUrl } : {}),
    client: (settings) => {
      if (!('clientId' in settings))
        throw new ConnectorError('provider_configuration_error', 'no OAuth client');
      return { id: settings.clientId, secret: settings.clientSecret };
    },
    clientAuth: auth.clientAuth === 'body' ? 'post' : 'basic',
    scopes: () => auth.scopes,
    scopeSeparator: separator,
    ...(auth.extraParams ? { extraParams: auth.extraParams } : {}),
    identify: (http) => identify(http),
    ...(fields
      ? {
          tokenResponse: (raw: unknown) => {
            const at = (name: keyof typeof fields) => {
              const run = fields[name];
              return run ? run({ response: raw }) : undefined;
            };
            const scopes = at('scopes');
            return {
              ...(raw as Record<string, unknown>),
              ...(fields.accessToken ? { access_token: at('accessToken') } : {}),
              ...(fields.refreshToken ? { refresh_token: at('refreshToken') ?? undefined } : {}),
              ...(fields.expiresIn ? { expires_in: at('expiresIn') ?? undefined } : {}),
              ...(fields.scopes
                ? { scope: Array.isArray(scopes) ? scopes.join(separator) : scopes }
                : {}),
            };
          },
        }
      : {}),
  });
}

/** A tool as a capability of the SDK: what the core lists, approves and runs. */
function capabilityOf(
  file: ConnectorFile,
  compiled: CompiledTool,
  kind: Kind,
): Capability<unknown> {
  const { tool } = compiled;
  const input = z.object(
    Object.fromEntries(
      Object.entries(tool.input).map(([name, field]) => [name, zodOf(field, 'input')]),
    ),
  );
  const output =
    tool.effect === 'read'
      ? z.object({
          records: z.array(compiled.record),
          ...(compiled.page ? { cursor: z.string().nullable() } : {}),
          withheld: z.int().min(0).describe('Records the approval does not cover, left out'),
        })
      : compiled.record;
  const toolName = `${slugOf(file.name)}_${tool.name}`;
  return {
    id: compiled.action,
    toolName,
    kind: kind.id,
    effect: tool.effect,
    title: tool.title,
    description: tool.description,
    input,
    output,
    ...(tool.effect === 'read'
      ? {
          list: {
            records: 'records',
            ...(compiled.page ? { cursor: { input: compiled.page.input, output: 'cursor' } } : {}),
          },
        }
      : {}),
    approval: {
      rule: { match: 'exact', ...(compiled.page ? { ignore: [compiled.page.input] } : {}) },
      asks: `wants to ${lowerFirst(tool.title)} in ${file.title}`,
      purpose: tool.title,
      ...(compiled.preview.length
        ? {
            // The developer's lines, then what is really sent, so a line cannot hide it.
            preview: (values: Record<string, unknown>): PreviewLine[] => [
              ...compiled.preview.map((line) => {
                let value: unknown;
                try {
                  value = line.value({ input: values });
                } catch {
                  value = '';
                }
                return {
                  label: line.label,
                  value: typeof value === 'string' ? value : JSON.stringify(value),
                };
              }),
              { label: 'Sends', value: sentValues(compiled, values) },
            ],
          }
        : {}),
    },
    run: (context: RunContext<unknown>, values: Record<string, unknown>) =>
      runTool(compiled, context, values),
  } as Capability<unknown>;
}

/**
 * The connector a checked file describes, over the APIs it imports (`importApi`
 * for each of `file.apis`); or every problem found, so a developer sees them
 * all at once.
 */
export function compileConnector(
  file: ConnectorFile,
  apis: Record<string, ImportedApi>,
): { connector: CompiledConnector; problems: [] } | { connector: null; problems: Problem[] } {
  const ctx: Context = { file, apis: {}, problems: [] };
  ctx.apis = marked(ctx, apis);
  const names = new Set<string>();
  file.tools.forEach((tool, i) => {
    if (names.has(tool.name))
      ctx.problems.push({
        path: `/tools/${i}/name`,
        message: `another tool is named ${tool.name}`,
      });
    names.add(tool.name);
  });
  for (const name of Object.keys(file.apis))
    if (!apis[name]) ctx.problems.push({ path: `/apis/${name}`, message: 'was not imported' });
  const pickers: Record<string, CompiledPicker> = {};
  for (const [name, picker] of Object.entries(file.options ?? {})) {
    const at = `/options/${name}`;
    const operation = operationOf(ctx, picker.call, `${at}/call`);
    if (operation && !operation.readOnly)
      ctx.problems.push({
        path: `${at}/call`,
        message: `${operation.id} may change data; a picker calls a GET`,
      });
    if (operation) checkParameters(ctx, picker.with ?? {}, operation, `${at}/with`);
    const withValues = compileWith(ctx, picker.with ?? {}, `${at}/with`);
    const items = expression(ctx, picker.items, 'picker', `${at}/items`);
    const value = expression(ctx, picker.value, 'picker_item', `${at}/value`);
    const label = expression(ctx, picker.label, 'picker_item', `${at}/label`);
    if (operation && items && value && label)
      pickers[name] = { operation, with: withValues, items, value, label };
  }
  const auth = compileAuth(ctx);
  const toolName = (tool: Tool) => `${slugOf(file.name)}_${tool.name}`;
  file.tools.forEach((tool, i) => {
    if (toolName(tool).length > 64)
      ctx.problems.push({
        path: `/tools/${i}/name`,
        message: 'makes a tool name longer than 64 characters with the connector’s',
      });
    if ((RESERVED_TOOL_NAMES as readonly string[]).includes(toolName(tool)))
      ctx.problems.push({
        path: `/tools/${i}/name`,
        message: `makes ${toolName(tool)}, a tool the server has`,
      });
  });

  const tools: CompiledTool[] = [];
  const capabilities: Capability<unknown>[] = [];
  const kinds = new Map<string, { kind: Kind; own: boolean }>();
  file.tools.forEach((tool, i) => {
    const result = compileTool(ctx, tool, i);
    if (!result) return;
    tools.push(result.compiled);
    capabilities.push(capabilityOf(file, result.compiled, result.kind));
    kinds.set(result.kind.id, { kind: result.kind, own: result.own });
  });
  if (ctx.problems.length || !auth) return { connector: null, problems: ctx.problems };
  const defines = [...kinds.values()].filter((k) => k.own).map((k) => k.kind);
  return {
    connector: {
      id: file.name,
      displayName: file.title,
      version: file.version,
      kinds: [...kinds.keys()],
      defines,
      capabilities,
      tools,
      pickers,
      definition: {
        id: file.name,
        displayName: file.title,
        kinds: [...kinds.keys()],
        ...(defines.length ? { defines } : {}),
        settings: (auth.type === 'api_key'
          ? z.object({})
          : oauthClientSettings) as z.ZodType<CustomSettings>,
        auth: auth as OAuthConnectorAuth<CustomSettings>,
        capabilities: capabilities as ConnectorDefinition<CustomSettings>['capabilities'],
      },
    },
    problems: [],
  };
}
