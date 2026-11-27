/**
 * The expressions a connector file writes, in CEL (D208): side-effect free,
 * always ending, type-checked when the file is compiled. Each place an
 * expression can stand sees only its own names (a guard sees `input` and
 * `limits`, a mapping `item`, `response` and `input`), and every place shares
 * one fixed list of built-in functions, so a file never ships code.
 *
 * JSON numbers that are whole go into CEL as its `int`, so `input.limit + 1`
 * works, and come back out as numbers.
 */
import { Environment } from '@marcbachmann/cel-js';

/** Where an expression stands, which decides the names it sees. */
export type Place =
  | 'guard'
  | 'with'
  | 'items'
  | 'page'
  | 'map'
  | 'release'
  | 'preview'
  | 'picker'
  | 'picker_item'
  | 'identify'
  | 'send';

const NAMES: Record<Place, readonly string[]> = {
  guard: ['input', 'limits'],
  with: ['input', 'limits'],
  items: ['response', 'input'],
  page: ['response', 'input'],
  map: ['item', 'response', 'input'],
  release: ['record', 'input', 'limits'],
  preview: ['input'],
  picker: ['response'],
  picker_item: ['item', 'response'],
  identify: ['response'],
  send: ['key'],
};

/** Raised when an expression fails while it runs, such as a field the answer lacks. */
export class ExpressionError extends Error {
  readonly expression: string;
  constructor(expression: string, message: string) {
    super(message);
    this.name = 'ExpressionError';
    this.expression = expression;
  }
}

const BASE64URL = /[+/=]/g;
const base64url = (bytes: Uint8Array) => {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(BASE64URL, (c) => (c === '+' ? '-' : c === '/' ? '_' : ''));
};
const base64 = (text: string) => {
  let binary = '';
  for (const b of new TextEncoder().encode(text)) binary += String.fromCharCode(b);
  return btoa(binary);
};

/** A time as milliseconds since 1970: an ISO 8601 text, or seconds or milliseconds as a number or numeric text. */
function millis(value: unknown): number {
  const number =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)
          ? Number(value)
          : null;
  // Below 10^11 it is seconds (until the year 5138), else milliseconds.
  const ms = number === null ? Date.parse(String(value)) : number < 1e11 ? number * 1000 : number;
  if (!Number.isFinite(ms)) throw new Error(`not a time: ${String(value)}`);
  return ms;
}

/** The address in `Ann <ann@example.com>`, or the text itself, trimmed. */
function address(text: string): string {
  return (/<([^<>]+)>\s*$/.exec(text)?.[1] ?? text).trim();
}

const noBreak = (what: string, text: string) => {
  if (/[\r\n]/.test(text)) throw new Error(`${what} has a line break`);
  return text;
};

/** A plain-text email as RFC 5322 text, for providers that send a raw message. */
function mimeMessage(to: string, subject: string, body: string): string {
  return [
    `To: ${noBreak('to', to)}`,
    `Subject: =?UTF-8?B?${base64(noBreak('subject', subject))}?=`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64(body).replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

/** The built-in functions every expression can call, by signature. */
const BUILT_INS: [string, (...args: never[]) => unknown][] = [
  ['lower(string): string', (s: string) => s.toLowerCase()],
  ['join(list, string): string', (list: unknown[], sep: string) => list.map(String).join(sep)],
  ['host(string): string', (url: string) => new URL(url).hostname.toLowerCase()],
  ['encode(string): string', (text: string) => encodeURIComponent(text)],
  ['iso(dyn): string', (value: unknown) => new Date(millis(value)).toISOString()],
  ['epoch_s(dyn): int', (value: unknown) => BigInt(Math.floor(millis(value) / 1000))],
  ['epoch_ms(dyn): int', (value: unknown) => BigInt(Math.floor(millis(value)))],
  ['address(string): string', (text: string) => address(text)],
  ['base64url(string): string', (text: string) => base64url(new TextEncoder().encode(text))],
  ['mime_message(string, string, string): string', mimeMessage],
];

/** The names of the built-in functions, for the docs and the portal's editor. */
export const BUILT_IN_NAMES = BUILT_INS.map(([signature]) =>
  signature.slice(0, signature.indexOf('(')),
);

const base = new Environment({
  unlistedVariablesAreDyn: false,
  homogeneousAggregateLiterals: false,
  limits: {
    maxAstNodes: 400,
    maxDepth: 32,
    maxListElements: 100,
    maxMapEntries: 100,
    maxCallArguments: 8,
  },
});
for (const [signature, handler] of BUILT_INS)
  base.registerFunction(signature, handler as (...args: unknown[]) => unknown);

const environments = Object.fromEntries(
  Object.entries(NAMES).map(([place, names]) => {
    const env = base.clone();
    for (const name of names) env.registerVariable(name, name === 'key' ? 'string' : 'dyn');
    return [place, env];
  }),
) as Record<Place, Environment>;

/**
 * The longest list an expression sees. With at most `MAX_MACROS` macros an
 * expression's work stays within the square of it, so none runs long.
 */
export const MAX_LIST = 1000;
/** The most list macros (`map`, `filter`, `all`, `exists`, `exists_one`) one expression may use. */
export const MAX_MACROS = 2;

/** JSON into CEL: whole numbers become `int`; a list longer than `MAX_LIST` is refused. */
export function toCel(value: unknown): unknown {
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : value;
  if (Array.isArray(value)) {
    if (value.length > MAX_LIST) throw new Error(`a list of more than ${MAX_LIST} entries`);
    return value.map(toCel);
  }
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toCel(v)]));
  return value;
}

/** CEL back into JSON: `int` becomes a number. */
export function fromCel(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(fromCel);
  if (value instanceof Map)
    return Object.fromEntries([...value].map(([k, v]) => [String(k), fromCel(v)]));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromCel(v)]));
  return value;
}

const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]!.trim();

/** An expression ready to run, over values given in JSON; it throws `ExpressionError`. */
export type Compiled = (names: Record<string, unknown>) => unknown;

/** The expression compiled for its place, or why it cannot be: a syntax, name or type error. */
export function compileExpression(
  expression: string,
  place: Place,
): { run: Compiled; problem: null } | { run: null; problem: string } {
  const env = environments[place];
  // A regular expression can take exponential time on the platform's engine.
  if (/\bmatches\s*\(/.test(expression))
    return {
      run: null,
      problem: 'matches() is not available: use startsWith, endsWith or contains',
    };
  const macros = expression.match(/\.\s*(map|filter|all|exists_one|exists)\s*\(/g)?.length ?? 0;
  if (macros > MAX_MACROS)
    return { run: null, problem: `uses ${macros} list macros; at most ${MAX_MACROS}` };
  let check: { valid: boolean; error?: unknown };
  try {
    check = env.check(expression);
  } catch (error) {
    return { run: null, problem: firstLine(error) };
  }
  if (!check.valid) {
    const problem = firstLine(check.error);
    // CEL types both branches of `?:` alike; null and a value differ.
    const hint = /^Ternary branches must have the same type, got '(null|dyn)'|and 'null'$/.test(
      problem,
    )
      ? ': wrap the other branch in dyn(), as in x == null ? null : dyn(x.trim())'
      : '';
    return { run: null, problem: problem + hint };
  }
  const parsed = env.parse(expression);
  const allowed = NAMES[place];
  return {
    run: (names) => {
      const context: Record<string, unknown> = {};
      try {
        for (const name of allowed) context[name] = toCel(names[name] ?? null);
        return fromCel(parsed(context));
      } catch (error) {
        throw new ExpressionError(expression, firstLine(error));
      }
    },
    problem: null,
  };
}

/** The names an expression reads after `variable.`, such as the limits a guard uses. */
export function fieldsRead(expression: string, variable: string): string[] {
  const found = new Set<string>();
  for (const match of expression.matchAll(
    new RegExp(`\\b${variable}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g'),
  ))
    found.add(match[1]!);
  return [...found];
}
