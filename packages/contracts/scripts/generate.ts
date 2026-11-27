/**
 * Renders `src/openapi.ts`: a TypeScript type for every schema in the client
 * API's contract (`contracts/openapi.json`, copied unchanged for compatibility
 * with the Embassys apps, docs/compatibility.md) and, for each operation, the body it
 * takes and the JSON it answers. The contract's schemas use a small part of
 * JSON Schema (objects, arrays, `anyOf`, `enum`, `$ref` and the scalar
 * types), so this script writes them itself: the usual generators need
 * TypeScript's compiler API, which TypeScript 7 does not ship.
 *
 * Run directly, writes the file; `tests/contracts.test.ts` fails when it is
 * out of date.
 */
import { readFile, writeFile } from 'node:fs/promises';

const ROOT = new URL('../', import.meta.url);
const CONTRACT = new URL('../../contracts/openapi.json', ROOT);

interface Schema {
  $ref?: string;
  type?: string;
  enum?: unknown[];
  anyOf?: Schema[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  title?: string;
  description?: string;
  format?: string;
}

interface Operation {
  operationId?: string;
  summary?: string;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
}

interface Contract {
  info: { title: string; version: string };
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
}

/**
 * A schema's name as a type: the contract's module-qualified names
 * (`envoy__api__routers__location__AsksOut`) lose their package and keep
 * the router's name (`LocationAsksOut`).
 */
export function typeName(name: string): string {
  const parts = name.replace(/^envoy__api__routers__/, '').split('__');
  return parts
    .map((part) =>
      part
        .split('_')
        .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
        .join(''),
    )
    .join('');
}

const PROPERTY = /^[A-Za-z_$][\w$]*$/;
const key = (name: string) => (PROPERTY.test(name) ? name : JSON.stringify(name));

/** A JSDoc comment from a schema's description, at the given indent. */
function doc(schema: Schema, indent: string): string {
  const text = schema.description?.trim();
  if (!text) return '';
  const lines = text.replaceAll('*/', '*\\/').split('\n');
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((line) => `${indent} *${line ? ` ${line}` : ''}`).join('\n')}\n${indent} */\n`;
}

/** A union's members, each once, in the order given. */
function union(members: string[]): string {
  const unique = [...new Set(members)];
  return unique.length ? unique.join(' | ') : 'never';
}

/** Parenthesised when a union, so `[]` applies to all of it. */
const element = (type: string) => (type.includes(' | ') ? `(${type})[]` : `${type}[]`);

export function render(schema: Schema | undefined, indent = ''): string {
  if (!schema || Object.keys(schema).length === 0) return 'unknown';
  if (schema.$ref) return typeName(schema.$ref.split('/').pop()!);
  if (schema.enum) return union(schema.enum.map((value) => JSON.stringify(value)));
  if (schema.anyOf) return union(schema.anyOf.map((one) => render(one, indent)));
  switch (schema.type) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array':
      return element(render(schema.items, indent));
    case 'object':
    case undefined:
      return object(schema, indent);
    default:
      return 'unknown';
  }
}

function object(schema: Schema, indent: string): string {
  const properties = Object.entries(schema.properties ?? {});
  const extra = schema.additionalProperties;
  // Without `additionalProperties`, a schema with properties has only the fields it names.
  const rest =
    extra === false || (extra === undefined && schema.properties)
      ? undefined
      : extra === true || extra === undefined
        ? 'unknown'
        : render(extra, indent);
  if (!properties.length)
    return rest === undefined ? 'Record<string, never>' : `Record<string, ${rest}>`;
  const inner = `${indent}  `;
  const required = new Set(schema.required ?? []);
  const lines = properties.map(
    ([name, value]) =>
      `${doc(value, inner)}${inner}${key(name)}${required.has(name) ? '' : '?'}: ${render(value, inner)};\n`,
  );
  // Most schemas forbid fields they do not name; a few allow more, kept as unknown.
  if (rest !== undefined)
    lines.push(
      `${inner}[key: string]: ${rest === 'unknown' ? 'unknown' : `${rest} | undefined`};\n`,
    );
  return `{\n${lines.join('')}${indent}}`;
}

/** The JSON body of a request or response, if it has one. */
const json = (content: Record<string, { schema?: Schema }> | undefined) =>
  content?.['application/json']?.schema;

export async function renderContract(): Promise<string> {
  const contract = JSON.parse(await readFile(CONTRACT, 'utf8')) as Contract;
  const out: string[] = [
    '// Generated by scripts/generate.ts from contracts/openapi.json. Do not edit.',
    `// ${contract.info.title} ${contract.info.version}: Envoy's client API, which Embassy serves (D28).`,
    '',
  ];
  for (const [name, schema] of Object.entries(contract.components.schemas).sort(([a], [b]) =>
    typeName(a).localeCompare(typeName(b)),
  )) {
    const type = render(schema);
    const comment = doc(schema, '');
    if (comment) out.push(comment.trimEnd());
    out.push(
      type.startsWith('{')
        ? `export interface ${typeName(name)} ${type}`
        : `export type ${typeName(name)} = ${type};`,
    );
    out.push('');
  }
  out.push(
    '/** Each operation by method and path: the JSON body it takes and the JSON it answers on success. */',
    'export interface Operations {',
  );
  for (const [path, methods] of Object.entries(contract.paths).sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    for (const [method, operation] of Object.entries(methods)) {
      const ok = Object.entries(operation.responses ?? {}).find(([status]) =>
        status.startsWith('2'),
      );
      const body = json(operation.requestBody?.content);
      const response = ok ? json(ok[1].content) : undefined;
      if (operation.summary) out.push(`  /** ${operation.summary.replaceAll('*/', '*\\/')} */`);
      out.push(
        `  ${JSON.stringify(`${method.toUpperCase()} ${path}`)}: {`,
        `    body: ${body ? render(body, '    ') : 'never'};`,
        `    response: ${ok?.[0] === '204' || !response ? 'null' : render(response, '    ')};`,
        '  };',
      );
    }
  out.push('}', '', '/** An operation by method and path, such as `GET /v1/me`. */');
  out.push('export type OperationId = keyof Operations;', '');
  return out.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await writeFile(new URL('src/openapi.ts', ROOT), await renderContract());
  console.log('wrote src/openapi.ts');
}
