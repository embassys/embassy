/**
 * What the apps offer and how they draw it, in the client API's shapes:
 * `GET /v1/catalog`, `GET /v1/connectors`, `GET /v1/connectors/{slug}` and
 * `GET /v1/templates/{ref}`. The bodies are the ones in `contracts/catalog/`,
 * kept as the Embassys apps know them (docs/compatibility.md); this server
 * only chooses which of those connectors and contracts it offers. The routes
 * are in `./routes/catalog.ts`.
 */
import { oauthOf, type ConnectorRegistry } from '@embassys/connector-sdk';
import * as z from 'zod';
import { isCustomId } from './custom-connectors.ts';
import catalog from '../../../contracts/catalog/catalog.json' with { type: 'json' };
import envoyConnectors from '../../../contracts/catalog/connectors.json' with { type: 'json' };
import envoyTemplates from '../../../contracts/catalog/templates.json' with { type: 'json' };
import { decodeCursor, encodeCursor } from './api.ts';
import type { ClientContract } from './client-contract.ts';

export { catalog };

type TemplateOut = (typeof envoyTemplates)[number];
type ConnectorOut = (typeof envoyConnectors)[number];

export type { TemplateOut };

export const TEMPLATES = new Map<string, TemplateOut>(envoyTemplates.map((t) => [t.ref, t]));
/**
 * The contracts made for plugins' capabilities that Envoy's catalog has not
 * got (`plugin-catalog.ts`), by ref. A capability ID has one contract
 * whichever connector serves it (`ConnectorRegistry.add`), so one map serves
 * every server in the process.
 */
const PLUGIN_TEMPLATES = new Map<string, TemplateOut>();

/** Keeps the contracts made for plugins, for `envoyTemplate`. */
export function rememberTemplates(templates: readonly TemplateOut[]): void {
  for (const template of templates)
    if (!PLUGIN_TEMPLATES.has(template.ref)) PLUGIN_TEMPLATES.set(template.ref, template);
}

/** The catalog's template for a ref, such as `calendar.read@1`, or the one made for a plugin's capability. */
export function envoyTemplate(ref: string): TemplateOut | undefined {
  return TEMPLATES.get(ref) ?? PLUGIN_TEMPLATES.get(ref);
}

/** A template as the apps get it: one made for a plugin is named by its UUID here. */
export async function servedId(template: TemplateOut): Promise<TemplateOut> {
  if (template.id) return template;
  const id = await uuid5(URL_NAMESPACE, `${CATALOG_ID_NAMESPACE}/templates/${template.ref}`);
  return { ...template, id };
}

/** Envoy's catalog with what a server's plugins add (`plugin-catalog.ts`), and its ETag. */
export function servedCatalog(contract: ClientContract): { body: unknown; etag: string } {
  const added = contract.catalog;
  if (
    !added.kinds.length &&
    !added.capabilities.length &&
    !added.connectors.length &&
    !added.enabled.length &&
    !Object.keys(added.served_by).length
  )
    return { body: catalog, etag: `"${catalog.version}"` };
  const version = `${catalog.version}+${fingerprint(JSON.stringify(added))}`;
  return {
    body: {
      ...catalog,
      version,
      kinds: [...catalog.kinds, ...added.kinds],
      contracts: { ...catalog.contracts, ...added.contracts },
      served_by: Object.fromEntries(
        [...new Set([...Object.keys(catalog.served_by), ...Object.keys(added.served_by)])].map(
          (id) => [
            id,
            [
              ...new Set([
                ...((catalog.served_by as Record<string, string[]>)[id] ?? []),
                ...(added.served_by[id] ?? []),
              ]),
            ],
          ],
        ),
      ),
      capabilities: [...catalog.capabilities, ...added.capabilities],
      connectors: [
        ...catalog.connectors.map((c) =>
          added.enabled.includes(c.slug) ? { ...c, availability: 'enabled' } : c,
        ),
        ...added.connectors,
      ],
    },
    etag: `"${version}"`,
  };
}

/** A short hash of text (FNV-1a), to tell one version of the added entries from another. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}
const MAX_SEARCH = 200;

/**
 * The URL whose paths name catalog entries in `uuid5(NAMESPACE_URL, …)`:
 * `<namespace>/connectors/<slug>` and `<namespace>/templates/<ref>`. The
 * Embassys apps keep connectors and templates by these IDs, so it is fixed for
 * compatibility (docs/compatibility.md); nothing is fetched from it.
 */
export const CATALOG_ID_NAMESPACE = 'https://envoy.embassys.ai';

/** A connector's catalog id; one not in `contracts/catalog` gets `uuid5(NAMESPACE_URL, …/connectors/<slug>)`. */
export async function catalogId(slug: string): Promise<string> {
  const known = envoyConnectors.find((c) => c.slug === slug);
  return known?.id ?? uuid5(URL_NAMESPACE, `${CATALOG_ID_NAMESPACE}/connectors/${slug}`);
}

export const URL_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

/** A name-based (SHA-1) UUID, as Python's `uuid.uuid5`. */
export async function uuid5(namespace: string, name: string): Promise<string> {
  const ns = Uint8Array.from(namespace.replaceAll('-', '').match(/../g)!, (h) => parseInt(h, 16));
  const bytes = new Uint8Array([...ns, ...new TextEncoder().encode(name)]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes)).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One connector this server offers: its catalog entry and the contracts it runs here, by ref. */
interface Offered {
  connector: Omit<ConnectorOut, 'id'> & { id: string };
  refs: string[];
  /** The longest an approval of each of its contracts lasts here, where its capability says (D141). */
  longest: Map<string, number>;
  /** Whether the server can connect it now: its provider is set up (`registry.get`). */
  configured: boolean;
  /**
   * Whether an account is connected through the provider's sign-in
   * (`POST /v1/connections/start`); false for the owner's devices, which are
   * connected on the device itself (`/v1/location/devices`, `/v1/calendar/devices`).
   */
  oauth: boolean;
}

/**
 * Each kind of data on each registered connector, as the catalog's connector,
 * with the catalog's contracts its capabilities run. A connector the catalog
 * hasn't got gets an entry in the same shape.
 */
export async function offered(
  registry: ConnectorRegistry,
  contract: ClientContract,
): Promise<Offered[]> {
  const found: Offered[] = [];
  for (const definition of registry.definitions()) {
    // Custom connectors (D208) are reached through the developer portal and find_actions, not the apps' catalog.
    if (isCustomId(definition.id)) continue;
    for (const kind of definition.kinds) {
      const { slug, name } = contract.service(definition, kind);
      const refs = definition.capabilities
        .filter((c) => c.kind === kind)
        .flatMap((c) =>
          contract.templateRefs(c.id).concat(contract.names(c, definition).templateRef),
        )
        .filter((ref) => envoyTemplate(ref));
      const known = envoyConnectors.find((c) => c.slug === slug);
      found.push({
        connector: known ?? {
          id: await catalogId(slug),
          slug,
          provider: definition.id,
          display_name: name,
          category: kind,
          docs_url: null,
          status: 'enabled',
          scope_sensitivity: 'standard',
          field_labels: {},
        },
        refs: [...new Set(refs)].sort(),
        longest: longestByRef(registry, contract),
        configured: Boolean(registry.get(definition.id)),
        oauth: Boolean(oauthOf(definition)),
      });
    }
  }
  return found;
}

export const detailQuery = z.object({
  search: z.string().max(MAX_SEARCH).optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** The longest an approval lasts for each contract whose capability limits it (`approval.maxDays`, D141). */
function longestByRef(registry: ConnectorRegistry, contract: ClientContract): Map<string, number> {
  const found = new Map<string, number>();
  for (const definition of registry.definitions())
    for (const capability of definition.capabilities) {
      const most = capability.approval.maxDays;
      if (most !== undefined)
        for (const ref of contract.templateRefs(capability.id)) found.set(ref, most);
    }
  return found;
}

/**
 * A catalog contract as this server answers it: Envoy's, but never allowing
 * longer than its capability does here, so the apps offer no more (D141).
 */
function limited(template: TemplateOut, longest: number | undefined): TemplateOut {
  return longest !== undefined && longest < template.max_validity_days
    ? { ...template, max_validity_days: longest }
    : template;
}

/** A catalog contract by its ref, as this server answers it (`GET /v1/templates/{ref}`). */
export function servedTemplate(
  ref: string,
  registry: ConnectorRegistry,
  contract: ClientContract,
): TemplateOut | undefined {
  const template =
    envoyTemplate(ref) ??
    (contract.unlistedTemplate(ref)?.template as unknown as TemplateOut | undefined);
  return template && limited(template, longestByRef(registry, contract).get(ref));
}

/** One connector with a page of its contracts, the client API's `ConnectorWithTemplates`. */
export async function withTemplates(
  { connector, refs, longest }: Offered,
  { search, cursor, limit }: { search?: string; cursor?: string; limit: number },
) {
  const filters = { slug: connector.slug, search: search ?? '' };
  const after = (await decodeCursor(cursor, filters, 1))?.[0] as string | undefined;
  const needle = search?.toLowerCase();
  const matching = refs
    .map((ref) => limited(envoyTemplate(ref)!, longest.get(ref)))
    .filter(
      (t) =>
        !needle || t.slug.toLowerCase().includes(needle) || t.name.toLowerCase().includes(needle),
    )
    .filter((t) => after === undefined || t.slug > after);
  const page = await Promise.all(matching.slice(0, limit).map(servedId));
  const next = matching.length > limit ? await encodeCursor([page.at(-1)!.slug], filters) : null;
  return { ...connector, templates: page, next_cursor: next };
}

/**
 * What `/app/api/setup` carries from the catalog: every offered
 * connector with its first page of contracts, the ones the server can connect
 * now (with the backend the app sends back to `POST /v1/connections/start`),
 * and the catalog the apps draw with. `connectors` is what the apps list under
 * Add account, so it holds only what that call takes: never the owner's
 * devices, which an iPhone or iPad offers itself, and a Mac or the web cannot
 * connect at all.
 */
export async function setupCatalog(
  registry: ConnectorRegistry,
  contract: ClientContract,
  off: ReadonlySet<string>,
) {
  const all = await offered(registry, contract);
  const listed = await Promise.all(all.map((one) => withTemplates(one, { limit: 25 })));
  return {
    // A service the admin turned off is not offered to connect (D43).
    connectors: listed
      .filter((one, i) => all[i]!.configured && all[i]!.oauth && !off.has(one.slug))
      .map((one) => ({ ...one, backend: 'composio.sessions' as const })),
    catalog: listed,
    definitions: servedCatalog(contract).body,
  };
}
