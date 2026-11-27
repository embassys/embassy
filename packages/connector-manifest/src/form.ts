/**
 * A connector file made from the developer portal's form (D221, D224): its
 * name, title, APIs and sign-in (OAuth 2 or an API key) as fields, and its
 * rule template (the tools, and the pickers they fill limits from) as YAML of
 * its own. The operations each API keeps are the ones the template and the
 * sign-in call, so nothing is listed twice. The rule template goes at the end
 * of the file as it was typed, so a problem the file has there is on the same
 * line of the template, less the lines before it.
 */
import { LineCounter, parseDocument, stringify } from 'yaml';
import { MANIFEST_FORMAT, RESERVED_OAUTH_PARAMS } from './schema.ts';
import type { Problem } from './types.ts';

/** Who the account is: one call, and where its ID and name are in the answer. */
interface FormIdentify {
  call: string;
  subject: string;
  label: string;
}

/** The form's fields, with each API's document already pinned by its SHA-256. */
export interface ConnectorForm {
  name: string;
  version: string;
  title: string;
  apis: {
    name: string;
    openapi: string;
    sha256: string;
    /** Headers every call to it sends. */
    headers?: Record<string, string>;
    /** Operations that only read though they are no GET. */
    readOnly?: string[];
  }[];
  auth:
    | {
        type: 'oauth2';
        /** Its own query, such as `?owner=user`, is sent with every sign-in. */
        authorizeUrl: string;
        tokenUrl: string;
        scopes: string[];
        clientAuth: 'basic' | 'body';
        identify: FormIdentify;
      }
    | {
        type: 'api_key';
        label: string;
        help?: string;
        send: { in: 'header' | 'query'; name: string; value: string };
        identify: FormIdentify;
      };
  rules: string;
}

/** The authorize address without its query, and the query as `extraParams`; or why not. */
function authorizeOf(
  url: string,
): { url: string; extra: Record<string, string> } | { problem: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { problem: 'must be an https address' };
  }
  const extra: Record<string, string> = {};
  for (const [name, value] of parsed.searchParams) {
    if ((RESERVED_OAUTH_PARAMS as readonly string[]).includes(name.toLowerCase()))
      return { problem: `${name} is one of OAuth’s own parameters, which Embassy sends itself` };
    extra[name] = value;
  }
  parsed.search = '';
  parsed.hash = '';
  return { url: parsed.toString(), extra };
}

/** What a rule template may hold: everything a file has that is not a field of the form. */
const RULE_KEYS = ['tools', 'options'];

/** The calls a rule template makes: each tool's and each picker's. */
function callsOf(rules: Record<string, unknown>): string[] {
  const calls: string[] = [];
  const add = (value: unknown) => {
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { call?: unknown }).call === 'string'
    )
      calls.push((value as { call: string }).call);
  };
  if (Array.isArray(rules.tools)) rules.tools.forEach(add);
  if (rules.options && typeof rules.options === 'object') Object.values(rules.options).forEach(add);
  return calls;
}

/**
 * The connector file the form describes, and the line of the file the rule
 * template starts on; or the template's own problems, each at its line.
 */
export function connectorFromForm(
  form: ConnectorForm,
): { text: string; rulesFrom: number; problems: [] } | { text: null; problems: Problem[] } {
  const lines = new LineCounter();
  const document = parseDocument(form.rules, { lineCounter: lines, uniqueKeys: true });
  if (document.errors.length)
    return {
      text: null,
      problems: document.errors.map((e) => ({
        path: '/rules',
        line: e.linePos?.[0].line,
        message: e.message.split('\n')[0]!,
      })),
    };
  let rules: unknown;
  try {
    rules = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return {
      text: null,
      problems: [{ path: '/rules', message: (error as Error).message.split('\n')[0]! }],
    };
  }
  if (!rules || typeof rules !== 'object' || Array.isArray(rules))
    return {
      text: null,
      problems: [{ path: '/rules', message: 'must start with tools: and the list of tools' }],
    };
  const extra = Object.keys(rules).filter((key) => !RULE_KEYS.includes(key));
  if (extra.length)
    return {
      text: null,
      problems: extra.map((key) => ({
        path: '/rules',
        line: lines.linePos(
          (
            document.contents as { items: { key: { range: number[]; value: unknown } }[] }
          ).items.find((item) => item.key.value === key)?.key.range[0] ?? 0,
        ).line,
        message: `${key} is not part of a rule template, which holds tools and options only`,
      })),
    };
  // Each API keeps the operations called on it; one called nowhere is a mistake.
  const calls = [...callsOf(rules as Record<string, unknown>), form.auth.identify.call];
  const apis: Record<
    string,
    {
      openapi: string;
      sha256: string;
      operations: string[];
      headers?: Record<string, string>;
      readOnly?: string[];
    }
  > = {};
  const problems: Problem[] = [];
  form.apis.forEach((api, index) => {
    const operations = [
      ...new Set(
        calls
          .filter((call) => call.startsWith(`${api.name}.`))
          .map((call) => call.slice(api.name.length + 1)),
      ),
    ];
    if (!operations.length)
      problems.push({
        path: `/apis/${index}`,
        message: `${api.name}: no tool and not the sign-in calls it; remove it, or call it as ${api.name}.<operationId>`,
      });
    for (const id of api.readOnly ?? [])
      if (!operations.includes(id))
        problems.push({
          path: `/apis/${index}/readOnly`,
          message: `${id}: no tool calls it, so it need not be marked as one that only reads`,
        });
    apis[api.name] = {
      openapi: api.openapi,
      sha256: api.sha256,
      operations,
      ...(api.headers && Object.keys(api.headers).length ? { headers: api.headers } : {}),
      ...(api.readOnly?.length ? { readOnly: api.readOnly } : {}),
    };
  });
  let auth: Record<string, unknown>;
  if (form.auth.type === 'oauth2') {
    const authorize = authorizeOf(form.auth.authorizeUrl);
    if ('problem' in authorize) {
      problems.push({ path: '/auth/authorizeUrl', message: authorize.problem });
      return { text: null, problems };
    }
    auth = {
      type: 'oauth2',
      authorizeUrl: authorize.url,
      tokenUrl: form.auth.tokenUrl,
      scopes: form.auth.scopes,
      clientAuth: form.auth.clientAuth,
      ...(Object.keys(authorize.extra).length ? { extraParams: authorize.extra } : {}),
      identify: form.auth.identify,
    };
  } else
    auth = {
      type: 'api_key',
      label: form.auth.label,
      ...(form.auth.help ? { help: form.auth.help } : {}),
      send: form.auth.send,
      identify: form.auth.identify,
    };
  if (problems.length) return { text: null, problems };
  const head = stringify({
    manifest: MANIFEST_FORMAT,
    name: form.name,
    version: form.version,
    title: form.title,
    apis,
    auth,
  });
  const rulesFrom = head.split('\n').length;
  return {
    text: `${head}${form.rules.endsWith('\n') ? form.rules : `${form.rules}\n`}`,
    rulesFrom,
    problems: [],
  };
}
