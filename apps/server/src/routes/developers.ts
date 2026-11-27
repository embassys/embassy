/**
 * The developer portal's API (D208, D212, D221, D224, D232, D233): anyone
 * signed in on a server whose custom connectors are On sees the connectors
 * they defined, and no one else's, and defines their own: a name after their username, its
 * sign-in (OAuth 2 or an API key), the OpenAPI documents it calls and its rule
 * template (the tools). Saving checks the name, the documents and the
 * template and keeps the version at once; its owner then connects an account
 * as they connect any other, from the web or a phone app. A connector is its
 * developer's alone to use.
 *
 * Scripts may publish an API key connector as a whole connector file instead
 * (`/v1/dev/check`, `/v1/dev/connectors`).
 *
 * A form's or a file's OpenAPI documents come with it (pasted, within the
 * request's cap) or are fetched from their https address, from a public
 * address only and at most `MAX_DOCUMENT_BYTES`. Only the operations kept are
 * stored, with the file's text, as a version that never changes.
 */
import {
  apiFromJson,
  apiToJson,
  compileConnector,
  connectorFromForm,
  importApi,
  type ConnectorForm,
  lineIn,
  MAX_DOCUMENT_BYTES,
  MAX_FILE_CHARS,
  oauthClientSettings,
  parseConnectorFile,
  sha256,
  type CompiledConnector,
  type ConnectorFile,
  type ImportedApi,
  type Problem,
} from '@embassys/connector-manifest';
import type { Fetch } from '@embassys/connector-sdk';
import { callbackPath } from '@embassys/core';
import * as z from 'zod';
import { ApiError } from '../api.ts';
import type { Id } from '@embassys/storage';
import { productStatus, productViews, type ProductView } from '../connections-api.ts';
import { removeAccount } from '../remove-account.ts';
import {
  CustomConflict,
  customPage,
  isCustomId,
  MAX_CONNECTORS_PER_DEVELOPER,
  MAX_VERSION_CHARS,
  MAX_VERSIONS,
  publicOnly,
  type CustomEntry,
  type CustomIndex,
  type StoredVersion,
} from '../custom-connectors.ts';
import { developerGuide } from '../developer-guide.ts';
import { parseBody } from '../errors.ts';
import { render } from '../pages.ts';
import { userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';
import { SettingsConflict } from '../settings.ts';

/** Names nobody gives a connector: the server's own and providers', besides the server's own services. */
export const RESERVED_NAMESPACES = [
  'embassy',
  'embassys',
  'admin',
  'official',
  'system',
  'google',
  'microsoft',
  'apple',
  'amazon',
  'aws',
  'cloudflare',
  'github',
  'slack',
  'notion',
  'todoist',
  'openai',
  'anthropic',
  'meta',
  'facebook',
  'stripe',
] as const;

/** How long fetching one document may take. */
const FETCH_MS = 30_000;

/** A connector's own name, after its developer's username: `@olive/tasks` is `tasks`. */
const NAME = /^[a-z][a-z0-9-]{1,38}$/;
/** A header's name: a token (RFC 9110). */
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
/** An API's short name, which its tools' calls start with. */
const API_NAME = /^[a-z][a-z0-9_]{0,47}$/;

const documentSource = z.union([
  z.strictObject({ text: z.string().min(1).max(1_800_000) }),
  z.strictObject({ url: z.url({ protocol: /^https$/ }).max(2000) }),
]);
const fileBody = z.strictObject({
  file: z.string().min(1).max(MAX_FILE_CHARS),
  documents: z.record(z.string().max(48), documentSource).default({}),
});

/** Who the account is: one call, and where its ID and name are in the answer. */
const identify = z.strictObject({
  call: z.string().trim().max(260),
  subject: z.string().trim().max(2000),
  label: z.string().trim().max(2000),
});

/** The portal's form (D221): every field of a connector but the rule template is a field of its own. */
const formBody = z.strictObject({
  /** Editing this connector of yours; left out for a new one. */
  id: z.string().max(90).optional(),
  name: z.string().trim().max(40).default(''),
  title: z.string().trim().min(1).max(60),
  apis: z
    .array(
      z.strictObject({
        name: z.string().trim().max(48),
        /** The document's https address, or the document itself; neither keeps the current version's. */
        url: z.string().trim().max(2000).default(''),
        text: z.string().max(1_800_000).default(''),
        /** Headers every call to it sends, one `Name: value` a line. */
        headers: z.string().max(6000).default(''),
        /** Operations that only read though they are no GET, separated by spaces or commas. */
        read_only: z.string().max(4000).default(''),
      }),
    )
    .min(1)
    .max(5),
  sign_in: z.enum(['oauth2', 'api_key']).default('oauth2'),
  oauth: z
    .strictObject({
      authorize_url: z.string().trim().max(2000),
      token_url: z.string().trim().max(2000),
      scopes: z.string().max(4000).default(''),
      client_auth: z.enum(['basic', 'body']).default('basic'),
      client_id: z.string().trim().min(1).max(500),
      /** Left empty when editing keeps the saved one. */
      client_secret: z.string().max(4000).default(''),
      identify,
    })
    .optional(),
  api_key: z
    .strictObject({
      /** What the key is called, such as Cloudflare API token. */
      label: z.string().trim().min(1).max(60),
      /** How to make one, shown where its owner types it. */
      help: z.string().trim().max(500).default(''),
      in: z.enum(['header', 'query']).default('header'),
      name: z.string().trim().max(100),
      value: z.string().trim().max(2000).default('key'),
      identify,
    })
    .optional(),
  rules: z.string().min(1).max(MAX_FILE_CHARS),
});
type FormBody = z.infer<typeof formBody>;

/** A name as it would be read: lower case, digits that look like letters as those letters, no hyphens. */
function skeleton(name: string): string {
  return name
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/[1!|]/g, 'l')
    .replace(/3/g, 'e')
    .replace(/5/g, 's')
    .replace(/rn/g, 'm')
    .replace(/[-_\s]/g, '');
}

/** The names of this server's own connectors and services, and the reserved ones, as `skeleton` reads them. */
function builtInNames(s: Services): Set<string> {
  const names = new Set<string>(RESERVED_NAMESPACES.map(skeleton));
  for (const definition of s.registry.definitions()) {
    if (isCustomId(definition.id)) continue;
    names.add(skeleton(definition.id));
    names.add(skeleton(definition.displayName));
    for (const kind of definition.kinds) {
      const service = s.contract.service(definition, kind);
      names.add(skeleton(service.slug));
      names.add(skeleton(service.name));
    }
  }
  return names;
}

/** Why a connector cannot be named `name`, or null. */
export function nameRefused(name: string, builtIn: ReadonlySet<string>): string | null {
  if (!NAME.test(name))
    return 'use 2 to 39 lowercase letters, digits and hyphens, starting with a letter';
  const shape = skeleton(name);
  for (const taken of builtIn)
    if (shape === taken || shape.startsWith(`${taken}official`))
      return `${name} is one of this server’s own services; choose another name`;
  return null;
}

const namespaceOf = (id: string) => id.slice(1, id.indexOf('/'));

/** Whether `next` is a later semantic version than `before`. */
export function later(next: string, before: string): boolean {
  const a = next.split('.').map(Number);
  const b = before.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

/** The version after `latest`: its next patch, or 1.0.0 for a connector's first. */
const nextVersion = (latest: string | undefined) => {
  if (!latest) return '1.0.0';
  const [major, minor, patch] = latest.split('.').map(Number);
  return `${major}.${minor}.${patch! + 1}`;
};

/** Reads at most `max` bytes of a response, refusing the rest. */
async function capped(response: Response, max: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length') ?? 0) > max)
    throw new ApiError(422, 'document_too_large', `The document is larger than ${max} bytes.`);
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader?.cancel().catch(() => {});
      throw new ApiError(422, 'document_too_large', `The document is larger than ${max} bytes.`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return all;
}

/** A document fetched from its public https address. */
async function fetchDocument(fetch: Fetch, url: string): Promise<Uint8Array<ArrayBuffer>> {
  let response: Response;
  try {
    response = await publicOnly(fetch)(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch {
    throw new ApiError(
      422,
      'document_unreachable',
      `${url} could not be fetched from a public address.`,
    );
  }
  if (!response.ok)
    throw new ApiError(422, 'document_unreachable', `${url} answered ${response.status}.`);
  return capped(response, MAX_DOCUMENT_BYTES);
}

/**
 * Puts a new revision in the settings row, so every instance builds the
 * server again with the custom connectors as they now stand (D211).
 */
export async function rebuild(s: Services): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await s.settings.raw();
    if (raw === null) return;
    try {
      await s.settings.update({ raw, settings: await s.settings.open(raw) }, (current) => ({
        ...current,
        customRevision: crypto.randomUUID(),
      }));
      return;
    } catch (failure) {
      if (!(failure instanceof SettingsConflict)) throw failure;
    }
  }
  throw new ApiError(409, 'conflict', 'The server’s settings kept changing; try again.');
}

/** How many checks and publishes one person makes in an hour: each may fetch and parse large documents. */
export const PUBLISHES_PER_HOUR = 30;

/** Counts one check or publish for `userId`, refusing one past the hour's limit. */
async function limited(s: Services, userId: string): Promise<void> {
  const count = await s.storage.system.rateLimits.hit(`dev-publish:${userId}`, 3600, new Date());
  if (count > PUBLISHES_PER_HOUR)
    throw new ApiError(
      429,
      'rate_limited',
      `At most ${PUBLISHES_PER_HOUR} checks and publishes an hour; try again later.`,
    );
}

/** A connector's name as tool names and kinds read it: `@acme/slack` is `acme_slack`. */
const slugOf = (id: string) => id.slice(1).replace(/[/-]/g, '_');

/** Applies a change to the index, as a 409 when it kept changing under it. */
async function change<T>(s: Services, fn: (index: CustomIndex) => T): Promise<T> {
  try {
    return await s.customStore.change(fn);
  } catch (failure) {
    if (failure instanceof CustomConflict) throw new ApiError(409, 'conflict', failure.message);
    throw failure;
  }
}

/** The problems, as the portal shows them: 422 with each one's place and line. */
const refused = (problems: Problem[], what = 'connector') =>
  new ApiError(
    422,
    'connector_invalid',
    `${problems.length} problem${problems.length === 1 ? '' : 's'} in the ${what}.`,
    { problems },
  );

/** A file read, its documents imported and compiled; or why not. */
async function compileFile(
  s: Services,
  body: z.infer<typeof fileBody>,
): Promise<{
  file: ConnectorFile;
  compiled: CompiledConnector;
  apis: Record<string, ImportedApi>;
}> {
  const parsed = parseConnectorFile(body.file);
  if (!parsed.file) throw refused(parsed.problems, 'connector file');
  const { file } = parsed;
  const apis: Record<string, ImportedApi> = {};
  const problems: Problem[] = [];
  for (const [name, spec] of Object.entries(file.apis)) {
    const given = body.documents[name];
    const source = given ?? (spec.openapi.startsWith('https://') ? { url: spec.openapi } : null);
    if (!source) {
      problems.push({
        path: `/apis/${name}/openapi`,
        message: 'is a path in the upload: send the document as documents.' + name,
      });
      continue;
    }
    const bytes =
      'text' in source
        ? new TextEncoder().encode(source.text)
        : await fetchDocument(s.ports.publicFetch ?? s.ports.fetch, source.url);
    const imported = await importApi(name, spec, bytes);
    if (imported.api) apis[name] = imported.api;
    else problems.push(...imported.problems);
  }
  if (problems.length) throw refused(problems, 'connector file');
  const compiled = compileConnector(file, apis);
  if (!compiled.connector) throw refused(compiled.problems, 'connector file');
  return { file, compiled: compiled.connector, apis };
}

/** The developer's username, which their connectors are named after. */
async function usernameOf(s: Services, userId: string): Promise<string> {
  const account = await s.auth.accounts.find(userId as never);
  if (!account?.username)
    throw new ApiError(
      409,
      'username_required',
      'Choose a username on Your account first: your connectors are named after it.',
    );
  return account.username;
}

/** What a version keeps of the form it was saved from, so its developer edits it again. */
export interface SavedForm {
  rules: string;
  apis: { name: string; url: string | null }[];
}

/** The form checked and compiled, as saving would keep it; or every problem, each at its field. */
async function checkForm(
  s: Services,
  userId: string,
  body: FormBody,
): Promise<{
  id: string;
  entry: CustomEntry | null;
  version: string;
  stored: StoredVersion;
  compiled: CompiledConnector;
  /** The OAuth client; null for an API key connector. */
  client: { clientId: string; clientSecret: string } | null;
}> {
  const { index } = await s.customStore.read();
  const problems: Problem[] = [];
  // The connector: one of yours by its ID, or a new one named after your username.
  let id: string;
  let entry: CustomEntry | null = null;
  if (body.id) {
    entry = index.connectors[body.id] ?? null;
    if (!entry || entry.ownerId !== userId) throw new ApiError(404, 'not_found');
    id = entry.id;
  } else {
    const username = await usernameOf(s, userId);
    id = `@${username}/${body.name}`;
    const why = nameRefused(body.name, builtInNames(s));
    if (why) problems.push({ path: '/name', message: why });
    else if (index.connectors[id])
      problems.push({ path: '/name', message: `you have a connector named ${body.name} already` });
    else if (Object.values(index.connectors).some((e) => slugOf(e.id) === slugOf(id)))
      problems.push({ path: '/name', message: `${id} reads the same as another connector’s name` });
    if (
      Object.values(index.connectors).filter((e) => e.ownerId === userId).length >=
      MAX_CONNECTORS_PER_DEVELOPER
    )
      throw new ApiError(
        409,
        'too_many_connectors',
        `A developer holds at most ${MAX_CONNECTORS_PER_DEVELOPER} connectors.`,
      );
  }
  // What the version it replaces kept: its documents, for an API given no new one.
  const current = entry ? await liveVersion(s, entry) : null;
  const currentFile = current ? parseConnectorFile(current.file).file : null;
  const https = (value: string, path: string) => {
    if (!/^https:\/\/[^\s]+$/.test(value))
      problems.push({ path, message: 'must be an https address' });
  };
  const { oauth, api_key: key } = body;
  if (body.sign_in === 'oauth2') {
    if (!oauth) throw refused([{ path: '/auth', message: 'give the OAuth 2 sign-in' }]);
    https(oauth.authorize_url, '/auth/authorizeUrl');
    https(oauth.token_url, '/auth/tokenUrl');
  } else if (!key) throw refused([{ path: '/auth', message: 'give the API key’s sign-in' }]);
  // Each API's document, pinned by its SHA-256, and what the form says of its calls.
  const pinned: ConnectorForm['apis'] = [];
  const marks = (api: FormBody['apis'][number], path: string) => {
    const headers: Record<string, string> = {};
    for (const line of api.headers.split('\n').map((l) => l.trim())) {
      if (!line) continue;
      const colon = line.indexOf(':');
      const name = line.slice(0, colon).trim();
      if (colon < 1 || !HEADER.test(name) || !line.slice(colon + 1).trim()) {
        problems.push({
          path: `${path}/headers`,
          message: `write each header as Name: value, such as Notion-Version: 2022-06-28`,
        });
        break;
      }
      headers[name] = line.slice(colon + 1).trim();
    }
    const readOnly = [...new Set(api.read_only.split(/[\s,]+/).filter(Boolean))];
    return {
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(readOnly.length ? { readOnly } : {}),
    };
  };
  const importProblems: Problem[] = [];
  // Run once the file is read, with the API as the file pins it.
  const importOne = async (name: string, bytes: Uint8Array<ArrayBuffer>, path: string) => {
    const spec = parsed.file?.apis[name];
    if (!spec) return null;
    const imported = await importApi(name, spec, bytes);
    if (imported.api) return imported.api;
    importProblems.push(...imported.problems.map((p) => ({ ...p, path: p.path || path })));
    return null;
  };
  const imports: (() => Promise<ImportedApi | null>)[] = [];
  const seen = new Set<string>();
  for (const [at, api] of body.apis.entries()) {
    const path = `/apis/${at}`;
    if (!API_NAME.test(api.name)) {
      problems.push({
        path,
        message: 'name it with lowercase letters, digits and _, such as tasks',
      });
      continue;
    }
    if (seen.has(api.name)) {
      problems.push({ path, message: `${api.name} is listed twice` });
      continue;
    }
    seen.add(api.name);
    const kept = currentFile?.apis[api.name];
    const marked = marks(api, path);
    if (api.text) {
      const bytes = new TextEncoder().encode(api.text);
      pinned.push({
        name: api.name,
        openapi: `${api.name}.openapi`,
        sha256: await sha256(bytes),
        ...marked,
      });
      imports.push(async () => importOne(api.name, bytes, path));
    } else if (api.url) {
      if (!/^https:\/\//.test(api.url)) {
        problems.push({ path, message: 'the document’s address must be https' });
        continue;
      }
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await fetchDocument(s.ports.publicFetch ?? s.ports.fetch, api.url);
      } catch (failure) {
        problems.push({
          path,
          message: failure instanceof Error ? failure.message : 'could not be fetched',
        });
        continue;
      }
      pinned.push({ name: api.name, openapi: api.url, sha256: await sha256(bytes), ...marked });
      imports.push(async () => importOne(api.name, bytes, path));
    } else if (kept && current?.apis[api.name]) {
      pinned.push({ name: api.name, openapi: kept.openapi, sha256: kept.sha256, ...marked });
      const stored = current.apis[api.name]!;
      imports.push(async () => apiFromJson(stored));
    } else problems.push({ path, message: 'give the document’s https address, or paste it' });
  }
  if (problems.length) throw refused(problems);
  const version = nextVersion(entry?.versions.at(-1)?.version);
  const made = connectorFromForm({
    name: id,
    version,
    title: body.title,
    apis: pinned,
    auth: oauth
      ? {
          type: 'oauth2',
          authorizeUrl: oauth.authorize_url,
          tokenUrl: oauth.token_url,
          scopes: oauth.scopes.split(/[\s,]+/).filter(Boolean),
          clientAuth: oauth.client_auth,
          identify: oauth.identify,
        }
      : {
          type: 'api_key',
          label: key!.label,
          ...(key!.help ? { help: key!.help } : {}),
          send: { in: key!.in, name: key!.name, value: key!.value },
          identify: key!.identify,
        },
    rules: body.rules,
  });
  if (made.text === null) throw refused(made.problems);
  // The problems of the whole file, each at the form's field: the template's at its own line.
  const place = (given: Problem): Problem => {
    let problem = given;
    // An operation the document lacks is the mistake of the call that names it.
    const missing = /^\/apis\/([^/]+)\/operations/.exec(problem.path);
    const operation = /^(.+) is not an operation in the document$/.exec(problem.message)?.[1];
    if (missing && operation) {
      const call = `${missing[1]}.${operation}`;
      const at = parsed.file?.tools.findIndex((t) => t.call === call) ?? -1;
      const path =
        at >= 0
          ? `/tools/${at}/call`
          : parsed.file?.auth.identify.call === call
            ? '/auth/identify/call'
            : problem.path;
      problem = { path, message: `${call} is not an operation in ${missing[1]}’s document` };
    }
    if (problem.line === undefined && made.text) {
      const line = lineIn(made.text, problem.path);
      if (line !== undefined) problem = { ...problem, line };
    }
    if (/^\/(tools|options)(\/|$)/.test(problem.path) || (!problem.path && problem.line))
      return {
        ...problem,
        path: `/rules${problem.path}`,
        ...(problem.line && problem.line >= made.rulesFrom
          ? { line: problem.line - made.rulesFrom + 1 }
          : {}),
      };
    const api = /^\/apis\/([^/]+)(.*)$/.exec(problem.path);
    if (api) {
      const at = pinned.findIndex((p) => p.name === api[1]);
      const { line: _line, ...rest } = problem;
      return { ...rest, path: `/apis/${at}${api[2]}` };
    }
    const { line: _line, ...rest } = problem;
    return rest;
  };
  const parsed = parseConnectorFile(made.text);
  if (!parsed.file) throw refused(parsed.problems.map(place));
  const apis: Record<string, ImportedApi> = {};
  for (const [at, load] of imports.entries()) {
    const api = await load();
    if (api) apis[pinned[at]!.name] = api;
  }
  if (importProblems.length) throw refused(importProblems.splice(0).map(place));
  const compiled = compileConnector(parsed.file, apis);
  if (!compiled.connector) throw refused(compiled.problems.map(place));
  // The client: its secret given, or the one saved when editing.
  let client: { clientId: string; clientSecret: string } | null = null;
  if (oauth) {
    let clientSecret = oauth.client_secret;
    if (!clientSecret && entry?.client)
      clientSecret = (await s.customStore.openClient(entry.id, entry.client)).clientSecret;
    if (!clientSecret) throw refused([{ path: '/auth/clientSecret', message: 'is required' }]);
    client = oauthClientSettings.parse({ clientId: oauth.client_id, clientSecret });
  }
  const form: SavedForm = {
    rules: body.rules,
    apis: body.apis.map((api) => ({
      name: api.name,
      url:
        api.url ||
        (api.text
          ? null
          : (currentForm(current)?.apis.find((a) => a.name === api.name)?.url ?? null)),
    })),
  };
  const stored: StoredVersion = {
    file: made.text,
    apis: Object.fromEntries(Object.entries(apis).map(([name, api]) => [name, apiToJson(api)])),
    form,
  };
  if (JSON.stringify(stored).length > MAX_VERSION_CHARS)
    throw new ApiError(
      422,
      'version_too_large',
      'The connector and the operations it keeps are too large to store.',
    );
  return { id, entry, version, stored, compiled: compiled.connector, client };
}

/** The version a connector serves, as stored. */
async function liveVersion(s: Services, entry: CustomEntry): Promise<StoredVersion | null> {
  const live = entry.versions.find((v) => v.version === entry.live) ?? entry.versions.at(-1);
  return live ? s.customStore.version(entry.id, live.hash) : null;
}

/** The form a version was saved from; null for one published as a whole file. */
const currentForm = (value: StoredVersion | null): SavedForm | null =>
  (value?.form as SavedForm | undefined) ?? null;

/** Who made a connector, as everyone sees it. */
async function makerOf(s: Services, ownerId: string) {
  const account = await s.auth.accounts.find(ownerId as never);
  return { name: account?.name ?? 'Someone', username: account?.username ?? null };
}

/**
 * The developer's own accounts of a connector (D236): connected, to sign in to
 * again, or disconnected (`revoked`), as `/v1/connections` names them. A
 * disconnected one stays here, though Connectors leaves it out (D235).
 */
function accountsOf(views: ProductView[], entry: CustomEntry) {
  return views
    .filter((view) => view.connection.connector === entry.id)
    .map((view) => ({
      id: view.id,
      external_account_label: view.connection.label,
      status: productStatus(view),
    }));
}

/** A connector in the portal’s list, as its developer sees it. */
async function listed(s: Services, entry: CustomEntry, userId: string, views?: ProductView[]) {
  return {
    id: entry.id,
    title: entry.title,
    maker: await makerOf(s, entry.ownerId),
    mine: entry.ownerId === userId,
    live: entry.live,
    updated_at: entry.updatedAt,
    tool_count: s.custom.served.get(entry.id)?.compiled.capabilities.length ?? 0,
    accounts: accountsOf(views ?? (await productViews(s, userId as Id<'user'>)), entry),
  };
}

/**
 * A connector's page, for its developer alone: everything it is made of and
 * what editing it needs. The OAuth client's secret is never in it.
 */
async function detail(s: Services, entry: CustomEntry, userId: string) {
  const mine = entry.ownerId === userId;
  const value = await liveVersion(s, entry);
  const file = value ? parseConnectorFile(value.file).file : null;
  const form = currentForm(value);
  const auth = file?.auth;
  const served = s.custom.served.get(entry.id);
  return {
    ...(await listed(s, entry, userId)),
    served: Boolean(served),
    suspended: entry.suspended,
    versions: entry.versions.map((v) => ({ version: v.version, published_at: v.publishedAt })),
    apis: Object.entries(file?.apis ?? {}).map(([name, api]) => ({
      name,
      url: form
        ? (form.apis.find((a) => a.name === name)?.url ?? null)
        : api.openapi.startsWith('https://')
          ? api.openapi
          : null,
      servers: [...new Set((value?.apis[name]?.operations ?? []).map((o) => o.server))].sort(),
      operations: api.operations,
      headers: api.headers ?? {},
      read_only: api.readOnly ?? [],
    })),
    sign_in:
      auth?.type === 'oauth2'
        ? {
            type: 'oauth2' as const,
            // As the developer typed it: with its own query, which every sign-in sends.
            authorize_url: auth.extraParams
              ? `${auth.authorizeUrl}?${new URLSearchParams(auth.extraParams)}`
              : auth.authorizeUrl,
            token_url: auth.tokenUrl,
            scopes: auth.scopes,
            client_auth: auth.clientAuth ?? 'basic',
            identify: {
              call: auth.identify.call,
              subject: auth.identify.subject,
              label: auth.identify.label,
            },
          }
        : auth?.type === 'api_key'
          ? {
              type: 'api_key' as const,
              label: auth.label,
              help: auth.help ?? null,
              send: auth.send,
              identify: {
                call: auth.identify.call,
                subject: auth.identify.subject,
                label: auth.identify.label,
              },
            }
          : null,
    redirect_uri: `${s.publicUrl}${callbackPath(entry.id)}`,
    /** The rule template it was saved with; null for one published as a whole file, whose file is shown instead. */
    rules: form?.rules ?? null,
    file: form ? null : (value?.file ?? null),
    tools: (served?.compiled.capabilities ?? []).map((c) => ({
      action: c.id,
      title: c.title,
      effect: c.effect,
      description: c.description,
    })),
    ...(mine && entry.client
      ? { client_id: (await s.customStore.openClient(entry.id, entry.client)).clientId }
      : {}),
    page: customPage(s.publicUrl, entry.id),
  };
}

/**
 * Makes a checked version the connector's live one, in the index:
 * a new connector's first, or the next of one of the developer's own. Refused
 * when the name was taken or the version passed meanwhile. Builds the server
 * again with it.
 */
async function commitVersion(
  s: Services,
  test: {
    ownerId: string;
    id: string;
    hash: string;
    version: string;
    title: string;
    /** The OAuth client, sealed for the index; null for an API key connector. */
    client: string | null;
    /** Whether the connector is new, so its name is checked again as it is saved. */
    created: boolean;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await change(s, (current) => {
    const before = current.connectors[test.id];
    if (test.created && before)
      throw new ApiError(409, 'name_taken', 'A connector of that name was saved meanwhile.');
    if (!test.created && (!before || before.ownerId !== test.ownerId))
      throw new ApiError(404, 'not_found');
    const latest = before?.versions.at(-1)?.version;
    if (latest && !later(test.version, latest))
      throw new ApiError(409, 'version_not_later', 'It was saved meanwhile; save it again.');
    if ((before?.versions.length ?? 0) >= MAX_VERSIONS)
      throw new ApiError(
        409,
        'too_many_versions',
        `A connector keeps at most ${MAX_VERSIONS} versions.`,
      );
    const next: CustomEntry = before ?? {
      id: test.id,
      ownerId: test.ownerId,
      title: test.title,
      tier: 'private',
      live: null,
      versions: [],
      suspended: null,
      testers: [],
      client: null,
      createdAt: now,
      updatedAt: now,
    };
    next.title = test.title;
    next.client = test.client;
    next.updatedAt = now;
    next.live = test.version;
    next.versions.push({
      version: test.version,
      hash: test.hash,
      publishedAt: now,
      review: 'none',
      notes: null,
    });
    current.connectors[test.id] = next;
  });
  await rebuild(s);
}

/** Whether this person has published a connector: the app then has Developers among its places. */
export async function publishes(s: Services, userId: string): Promise<boolean> {
  const { index } = await s.customStore.read();
  return Object.values(index.connectors).some((entry) => entry.ownerId === userId);
}

export const developerRoutes: RouteModule = (app, s) => {
  // The open guide to writing a connector, for anyone to read (D221).
  app.get('/developers/guide', (c) => render(c, developerGuide(s.brand, s.publicUrl)));

  // Only while the switch is On does anyone build connectors (D208).
  app.use('/v1/dev/*', async (_c, next) => {
    if (s.value.customConnectors !== 'on')
      throw new ApiError(
        404,
        'custom_connectors_off',
        'This server’s admin has not turned custom connectors on.',
      );
    await next();
  });

  // The connectors the person signed in defined, latest first (D233): nobody
  // lists or reads anyone else's.
  app.get('/v1/dev/connectors', async (c) => {
    const user = userOf(c);
    const { index } = await s.customStore.read();
    const mine = Object.values(index.connectors).filter((entry) => entry.ownerId === user.userId);
    const views = await productViews(s, user.userId);
    const all = await Promise.all(mine.map((entry) => listed(s, entry, user.userId, views)));
    return c.json(all.sort((a, b) => b.updated_at.localeCompare(a.updated_at)));
  });

  // Someone else's connector is not found, as one that does not exist.
  app.get('/v1/dev/connectors/:id', async (c) => {
    const user = userOf(c);
    const entry = (await s.customStore.read()).index.connectors[c.req.param('id')];
    if (!entry || entry.ownerId !== user.userId) throw new ApiError(404, 'not_found');
    return c.json(await detail(s, entry, user.userId));
  });

  // Deletes a connector of yours (D236): each of your accounts of it is
  // removed as Remove removes one, ending what used it, then the connector
  // itself, so its name is free again. Someone else's is not found.
  app.delete('/v1/dev/connectors/:id', async (c) => {
    const user = userOf(c);
    const id = c.req.param('id');
    const entry = (await s.customStore.read()).index.connectors[id];
    if (!entry || entry.ownerId !== user.userId) throw new ApiError(404, 'not_found');
    let removed = 0;
    for (const view of await productViews(s, user.userId))
      if (view.connection.connector === id && (await removeAccount(s, user.userId, view)))
        removed++;
    await change(s, (current) => {
      if (current.connectors[id]?.ownerId !== user.userId) throw new ApiError(404, 'not_found');
      delete current.connectors[id];
    });
    await rebuild(s);
    return c.json({ deleted: true, accounts_removed: removed });
  });

  // The form checked as saving checks it, short of the sign-in; nothing is stored.
  app.post('/v1/dev/form/check', async (c) => {
    const user = userOf(c);
    await limited(s, user.userId);
    const checked = await checkForm(s, user.userId, await parseBody(c, formBody));
    return c.json({
      id: checked.id,
      version: checked.version,
      redirect_uri: `${s.publicUrl}${callbackPath(checked.id)}`,
      tools: checked.compiled.capabilities.map((t) => ({
        action: t.id,
        title: t.title,
        effect: t.effect,
      })),
    });
  });

  // Saves the form (D232): checked as `form/check` checks it, then kept as the
  // connector's live version at once. Its owner connects an account the way
  // any connector is connected, and that sign-in is what tries it.
  app.post('/v1/dev/form/save', async (c) => {
    const user = userOf(c);
    await limited(s, user.userId);
    const checked = await checkForm(s, user.userId, await parseBody(c, formBody));
    const hash = await s.customStore.putVersion(checked.id, checked.stored);
    await commitVersion(s, {
      ownerId: user.userId,
      id: checked.id,
      hash,
      version: checked.version,
      title: checked.compiled.displayName,
      client: checked.client ? await s.customStore.sealClient(checked.id, checked.client) : null,
      created: checked.entry === null,
    });
    return c.json({ id: checked.id, version: checked.version });
  });

  // A whole connector file checked, storing nothing: what publishing would refuse, or what it would publish.
  app.post('/v1/dev/check', async (c) => {
    await limited(s, userOf(c).userId);
    const body = await parseBody(c, fileBody);
    const { compiled } = await compileFile(s, body);
    return c.json({
      id: compiled.id,
      title: compiled.displayName,
      version: compiled.version,
      tools: compiled.capabilities.map((t) => ({ action: t.id, title: t.title, effect: t.effect })),
    });
  });

  // Publishes an API key connector's file under your username; an OAuth one is saved from the form, which keeps its client.
  app.post('/v1/dev/connectors', async (c) => {
    const user = userOf(c);
    await limited(s, user.userId);
    const body = await parseBody(c, fileBody);
    const { file, compiled, apis } = await compileFile(s, body);
    if (file.auth.type === 'oauth2')
      throw new ApiError(
        422,
        'sign_in_untested',
        'An OAuth connector is saved from the portal’s form, which keeps its client.',
      );
    const username = await usernameOf(s, user.userId);
    if (namespaceOf(file.name) !== username)
      throw new ApiError(
        403,
        'namespace_not_yours',
        `Name it @${username}/<name>: after your username.`,
      );
    const own = file.name.slice(file.name.indexOf('/') + 1);
    const why = nameRefused(own, builtInNames(s));
    if (why) throw new ApiError(422, 'name_reserved', why);
    const stored: StoredVersion = {
      file: body.file,
      apis: Object.fromEntries(Object.entries(apis).map(([name, api]) => [name, apiToJson(api)])),
    };
    if (JSON.stringify(stored).length > MAX_VERSION_CHARS)
      throw new ApiError(
        422,
        'version_too_large',
        'The file and the operations it keeps are too large to store.',
      );
    const hash = await s.customStore.putVersion(file.name, stored);
    const now = new Date().toISOString();
    const entry = await change(s, (current) => {
      const all = Object.values(current.connectors);
      const before = current.connectors[file.name];
      if (before && before.ownerId !== user.userId)
        throw new ApiError(403, 'namespace_taken', `${file.name} belongs to another developer.`);
      const clash = all.find((e) => e.id !== file.name && slugOf(e.id) === slugOf(file.name));
      if (clash)
        throw new ApiError(
          409,
          'name_taken',
          `${file.name} reads the same as ${clash.id}; choose another name.`,
        );
      if (
        !before &&
        all.filter((e) => e.ownerId === user.userId).length >= MAX_CONNECTORS_PER_DEVELOPER
      )
        throw new ApiError(
          409,
          'too_many_connectors',
          `A developer holds at most ${MAX_CONNECTORS_PER_DEVELOPER} connectors.`,
        );
      const latest = before?.versions.at(-1)?.version;
      if (latest && !later(file.version, latest))
        throw new ApiError(409, 'version_not_later', `Publish a version after ${latest}.`);
      if ((before?.versions.length ?? 0) >= MAX_VERSIONS)
        throw new ApiError(
          409,
          'too_many_versions',
          `A connector keeps at most ${MAX_VERSIONS} versions.`,
        );
      const next: CustomEntry = before ?? {
        id: file.name,
        ownerId: user.userId,
        title: compiled.displayName,
        tier: 'private',
        live: null,
        versions: [],
        suspended: null,
        testers: [],
        client: null,
        createdAt: now,
        updatedAt: now,
      };
      next.title = compiled.displayName;
      next.updatedAt = now;
      next.versions.push({
        version: file.version,
        hash,
        publishedAt: now,
        review: 'none',
        notes: null,
      });
      next.live = file.version;
      current.connectors[file.name] = next;
      return next;
    });
    await rebuild(s);
    return c.json({ id: entry.id, version: file.version, live: entry.live, hash }, 201);
  });
};
