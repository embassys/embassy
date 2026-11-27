/**
 * Reads a connector file: YAML (or JSON, which is YAML too) checked against
 * `connectorSchema`, each problem with its place in the file and its line.
 * Uses a validator that never compiles code, so it runs on every platform the
 * server does, Workers included.
 */
import { Validator, type OutputUnit } from '@cfworker/json-schema';
import { isNode, LineCounter, parseDocument, type Document } from 'yaml';
import { connectorSchema } from './schema.ts';
import type { ConnectorFile, Problem } from './types.ts';

/** The largest connector file read, in characters. */
export const MAX_FILE_CHARS = 256 * 1024;

const validator = new Validator(connectorSchema as object, '2020-12', false);

/** The keywords whose failure is the problem itself, not a wrapper around ones deeper down. */
const LEAVES = new Set([
  'required',
  'type',
  'const',
  'enum',
  'pattern',
  'format',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
]);

const pointer = (location: string) => location.replace(/^#/, '');

/** What the schema holds at a keyword's location, such as `#/$defs/tool/additionalProperties`. */
function schemaAt(location: string): unknown {
  let node: unknown = connectorSchema;
  for (const segment of pointer(location).split('/').slice(1)) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[unescape(segment)];
    // The validator's locations pass through `$ref`s: follow one to what it names.
    if (segment === '$ref' && typeof node === 'string') node = schemaAt(node);
  }
  return node;
}
const unescape = (segment: string) =>
  decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~');

/**
 * The validator's output as one problem each: the leaves, unknown fields once
 * each, and an alternative that matched none of its forms once, without the
 * failures of each form it tried.
 */
function schemaProblems(errors: readonly OutputUnit[]): Problem[] {
  const alternatives = errors.filter((e) => e.keyword === 'oneOf').map((e) => e.keywordLocation);
  const inAlternative = (e: OutputUnit) =>
    alternatives.some((at) => e.keywordLocation.startsWith(`${at}/`));
  // The validator also reports a known property that failed its own schema as
  // failing `additionalProperties`; only a property no `properties` names is unknown.
  const failedKnown = new Set(
    errors
      .filter((e) => e.keyword === 'properties')
      .map((e) => `${e.instanceLocation}|${/"(.*)"/.exec(e.error)?.[1]}`),
  );
  const problems: Problem[] = [];
  const seen = new Set<string>();
  const add = (path: string, message: string) => {
    const key = `${path}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push({ path, message });
  };
  for (const e of errors) {
    if (inAlternative(e)) continue;
    if (e.keyword === 'oneOf')
      add(pointer(e.instanceLocation), 'matches none of the forms allowed here');
    else if (e.keyword === 'additionalProperties') {
      // Only `additionalProperties: false` refuses a name; a schema there checks an entry,
      // whose own failures are reported deeper down.
      if (schemaAt(e.keywordLocation) !== false) continue;
      const name = /"(.*)"/.exec(e.error)?.[1];
      if (name !== undefined && !failedKnown.has(`${e.instanceLocation}|${name}`))
        add(`${pointer(e.instanceLocation)}/${name}`, 'is not a field here');
    } else if (LEAVES.has(e.keyword)) add(pointer(e.instanceLocation), e.error);
  }
  return problems;
}

/** The line a JSON Pointer's value starts on, or the nearest parent's. */
function lineOf(document: Document, lines: LineCounter, path: string): number | undefined {
  const segments = path.split('/').slice(1).map(unescape);
  for (let n = segments.length; n >= 0; n--) {
    const keys = segments.slice(0, n).map((s) => (/^\d+$/.test(s) ? Number(s) : s));
    const node = n === 0 ? document.contents : document.getIn(keys, true);
    if (isNode(node) && node.range) return lines.linePos(node.range[0]).line;
  }
  return undefined;
}

/** The line `path` (a JSON Pointer) is on in a file's text, or the nearest line above it that is. */
export function lineIn(text: string, path: string): number | undefined {
  const lines = new LineCounter();
  return lineOf(parseDocument(text, { lineCounter: lines }), lines, path);
}

/** A connector file read from its text, or why it cannot be. */
export function parseConnectorFile(
  text: string,
): { file: ConnectorFile; problems: [] } | { file: null; problems: Problem[] } {
  if (text.length > MAX_FILE_CHARS)
    return {
      file: null,
      problems: [{ path: '', message: `is longer than ${MAX_FILE_CHARS} characters` }],
    };
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, uniqueKeys: true });
  if (document.errors.length)
    return {
      file: null,
      problems: document.errors.map((e) => ({
        path: '',
        line: e.linePos?.[0].line,
        message: e.message.split('\n')[0]!,
      })),
    };
  // No aliases: a file has no use for them, and they can make a small file huge.
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return {
      file: null,
      problems: [{ path: '', message: (error as Error).message.split('\n')[0]! }],
    };
  }
  const checked = checkConnectorFile(value);
  if (checked.file) return checked;
  return {
    file: null,
    problems: checked.problems.map((p) => {
      const line = lineOf(document, lines, p.path);
      return line === undefined ? p : { ...p, line };
    }),
  };
}

/** A connector file already parsed, such as JSON a portal sent, checked against the schema. */
export function checkConnectorFile(
  value: unknown,
): { file: ConnectorFile; problems: [] } | { file: null; problems: Problem[] } {
  const result = validator.validate(value);
  if (result.valid) return { file: value as ConnectorFile, problems: [] };
  return { file: null, problems: schemaProblems(result.errors) };
}
