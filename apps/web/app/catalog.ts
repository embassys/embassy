// The kinds, capabilities and connectors the server defines (GET /v1/catalog,
// docs/connectors.md#connector-definitions), so a connector added on the
// server is named, marked, linked and worded here without a web release
// (docs/dynamic-connectors-design.md, phase 3). The page's setup carries it
// (`setup.definitions`); the session sets it once it has the setup.
//
// Everything here falls back to plain words for something the catalog does
// not name, such as an account of a connector since withdrawn.

export interface CatalogKind {
  id: string;
  display_name: string;
  symbol: string;
  renderer: string;
  noun: { one: string; other: string };
  order: number;
  fields: Record<string, string>;
}

export interface Plural {
  one: string;
  other: string;
  none?: string;
}

export interface Status {
  title: string;
  detail: string;
}

/** A capability's words, its contract's own applied (`present.contracts`). */
export interface Words {
  purpose?: string;
  asks?: string;
  theirs?: string;
  review?: string;
  name?: string;
  asks_detail?: string;
  footer?: string;
  approving?: string;
  short?: string;
  short_theirs?: string;
  done?: Plural;
  done_theirs?: Plural;
  shared?: Plural;
  loading?: Status;
  preparing?: Status;
}

export interface CatalogOption {
  name: string;
  in: "bindings" | "approval";
  type: "list" | "choice" | "switch";
  label: string;
  hint: string;
  default?: unknown;
  max?: number;
  connectors?: string[];
  otherwise?: unknown;
  choices?: { value: string; label: string; short: string }[];
  on?: string;
  off?: string;
  requires_field?: string;
}

export interface CatalogCapability {
  id: string;
  kind: string;
  title: string;
  effect: "read" | "mutation";
  pagination: boolean;
  connectors: string[];
  renderer: string;
  mcp?: { tool: string; action?: string };
  present?: Words & { contracts?: Record<string, Words> };
  options?: CatalogOption[];
}

export interface CatalogConnector {
  slug: string;
  kind: string;
  provider: string;
  display_name: string;
  availability: string;
  platforms: string[];
  connect: "oauth" | "device" | "built_in";
  brand?: { mark: string; color: string };
  open_label?: string;
  link?: string;
  field_labels?: Record<string, string>;
}

export interface Catalog {
  version: string;
  kinds: CatalogKind[];
  capabilities: CatalogCapability[];
  connectors: CatalogConnector[];
  contracts: Record<string, string>;
  /** Which connectors' accounts serve each contract, as the service decides it (`bundle.serves`). */
  served_by: Record<string, string[]>;
}

let current: Catalog | null = null;

/** Set the catalog the page draws with; the session calls it with the setup's. */
export function setCatalog(catalog: Catalog | null | undefined) {
  current = catalog ?? null;
}

export const catalog = () => current;

export const connectorOf = (slug: string | null | undefined) =>
  slug ? current?.connectors.find((c) => c.slug === slug) : undefined;

export const kindDef = (id: string | null | undefined) => (id ? current?.kinds.find((k) => k.id === id) : undefined);

const contractId = (ref: string) => ref.split("@")[0] ?? "";

/** The capability a contract is for (`email.from@3` → email.search), or an operation itself. */
export function capabilityOf(ref: string | null | undefined): CatalogCapability | undefined {
  if (!ref || !current) return undefined;
  const id = contractId(ref);
  const operation = current.contracts[id] ?? id;
  return current.capabilities.find((c) => c.id === operation);
}

/** The connectors whose accounts serve a contract, or undefined when the catalog does not know it. */
export const servedBy = (ref: string | null | undefined) => (ref && current ? current.served_by?.[contractId(ref)] : undefined);

/** A contract's words: its capability's, with the contract's own overrides. */
export function wordsOf(ref: string | null | undefined): Words {
  const capability = capabilityOf(ref);
  const { contracts, ...words } = capability?.present ?? {};
  return { ...words, ...(ref ? contracts?.[contractId(ref)] : undefined) };
}

/** A plural phrase for a count: `none` for nothing when it has one, `{count}` filled. */
export function countWords(phrase: Plural | undefined, n: number): string | undefined {
  if (!phrase) return undefined;
  const text = n === 0 && phrase.none ? phrase.none : n === 1 ? phrase.one : phrase.other;
  return text.replace(/\{count\}/g, String(n));
}

/**
 * Fill a phrase's placeholders, or undefined when one has no value: the
 * caller then uses the phrase without them. A list fills with its first item
 * and how many more ("anna@example.com and 2 more").
 */
export function fill(text: string | undefined, values: Record<string, unknown>): string | undefined {
  if (!text) return undefined;
  let missing = false;
  const out = text.replace(/\{([a-z_]+)\}/g, (_, key: string) => {
    const value = values[key];
    const list = (Array.isArray(value) ? value : [value]).filter((v) => typeof v === "string" && v.trim()) as string[];
    if (!list.length) {
      missing = true;
      return "";
    }
    return list[0]!.trim() + (list.length > 1 ? ` and ${list.length - 1} more` : "");
  });
  return missing ? undefined : out;
}

/** A connector's https link for a record (`{id}` filled), or "". */
export function connectorLink(slug: string | null | undefined, id: unknown): string {
  const link = connectorOf(slug)?.link;
  return link && typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) ? link.replace(/\{id\}/g, id) : "";
}

/**
 * The connector a record's https address belongs to, by the origin of its
 * `link` (Google Docs for docs.google.com), or undefined: only a connector
 * that says where its records open is offered as "Open in …".
 */
export function connectorForUrl(url: unknown): CatalogConnector | undefined {
  if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    // An address with a user or password in it is never one of the service's own pages.
    if (parsed.username || parsed.password) return undefined;
    const origin = parsed.origin;
    return current?.connectors.find(
      (c) => c.link && c.open_label && new URL(c.link.replace(/\{id\}/g, "x")).origin === origin,
    );
  } catch {
    return undefined;
  }
}
