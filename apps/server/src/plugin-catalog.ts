/**
 * What the apps' catalog says of a plugin's kinds of data, capabilities,
 * services and contracts that Envoy's catalog has not got (D154), so a
 * connector added to a server is named, worded and drawn by every app
 * without a release: the phone and web apps read `GET /v1/catalog` and
 * `GET /v1/templates/{ref}`, and the MCP card reads the presentation each
 * result carries. All of it comes from what the connector already declares:
 * its kind's label and record, the capability's title, description, input,
 * approval words and limits, and the service's slug and name. A new kind is
 * drawn by the apps' generic layout, each record's fields as labelled rows.
 */
import {
  deviceOf,
  standardKinds,
  type AnyConnectorPlugin,
  type Kind,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import { catalog, rememberTemplates, TEMPLATES, type TemplateOut } from './catalog.ts';
import type { ClientContract } from './client-contract.ts';

export interface KindEntry {
  id: string;
  display_name: string;
  symbol: string;
  renderer: string;
  noun: { one: string; other: string };
  order: number;
  fields: Record<string, string>;
}

type Plural = { one: string; other: string; none?: string };

export interface CapabilityEntry {
  id: string;
  kind: string;
  title: string;
  effect: 'read' | 'mutation';
  pagination: boolean;
  connectors: string[];
  renderer: string;
  mcp: { tool: string };
  /** The owner's choices on approving, as Envoy's catalog describes them (D261). */
  options?: CatalogOption[];
  present: {
    purpose: string;
    asks: string;
    theirs: string;
    name: string;
    review?: string;
    done?: Plural;
    done_theirs?: Plural;
    shared?: Plural;
  };
}

/** One of the owner's choices, in Envoy's catalog's shape, for the services named. */
export type CatalogOption = Record<string, unknown> & { name: string; connectors: string[] };

export interface ConnectorEntry {
  slug: string;
  kind: string;
  provider: string;
  display_name: string;
  availability: string;
  platforms: string[];
  connect: 'oauth' | 'device';
}

/** The entries a server's plugins add to Envoy's catalog. */
export interface PluginCatalog {
  kinds: KindEntry[];
  capabilities: CapabilityEntry[];
  connectors: ConnectorEntry[];
  /**
   * Services Envoy's catalog lists as `disabled` (such as Outlook) that a
   * plugin here serves: offered as enabled.
   */
  enabled: string[];
  /** Contract ID → capability, as the catalog's `contracts`. */
  contracts: Record<string, string>;
  /** Contract ID → the services that serve it, as the catalog's `served_by`. */
  served_by: Record<string, string[]>;
  templates: TemplateEntry[];
}

/** A contract made for a capability, in the shape of Envoy's templates (`GET /v1/templates/{ref}`). */
export interface TemplateEntry {
  /** Empty until served: `servedId` names it by its UUID. */
  id: string;
  slug: string;
  version: number;
  ref: string;
  name: string;
  description: string;
  param_schema: Record<string, unknown>;
  tool: string;
  operation: string;
  output_schema: Record<string, unknown>;
  effect: 'read' | 'mutation';
  guardrails: { before_release: 'optional' } | { before_mutation: 'optional' };
  returned_fields: string[];
  narrowable_params: string[];
  max_data_window_days: number | null;
  max_validity_days: number;
  default_rate_limit: { requests_per_hour: number; records_per_day: number };
}

const KNOWN_KINDS = new Set(catalog.kinds.map((k) => k.id));
const KNOWN_CONNECTORS = new Set(catalog.connectors.map((c) => c.slug));
/** Envoy's services it lists as off (`disabled`), such as Outlook; `beta` ones are offered. */
const OFF_IN_ENVOY = new Set(
  catalog.connectors.filter((c) => c.availability === 'disabled').map((c) => c.slug),
);
const KNOWN_CAPABILITIES = new Set(catalog.capabilities.map((c) => c.id));

/**
 * The owner's choices Envoy's catalog describes, by their binding's name
 * (`send_updates`, `calendars`): a capability a plugin adds that takes the
 * same choice is described the same way, so the apps ask it on approving
 * (D261: changing an event asks for the invitations as adding one does).
 */
const ENVOY_OPTIONS = new Map<string, Record<string, unknown> & { name: string }>();
for (const capability of catalog.capabilities as { options?: { name: string }[] }[])
  for (const option of capability.options ?? [])
    if (!ENVOY_OPTIONS.has(option.name)) ENVOY_OPTIONS.set(option.name, option);

/** A plugin capability's choices Envoy's catalog describes, for the service `slug`. */
function optionsOf(capability: { bindings?: { name: string }[] }, slug: string): CatalogOption[] {
  return (capability.bindings ?? []).flatMap((binding) => {
    const option = ENVOY_OPTIONS.get(binding.name);
    return option ? [{ ...option, connectors: [slug] }] : [];
  });
}
/** After Envoy's kinds, in the order the plugins give them. */
const FIRST_ORDER = 100;
/** Envoy's for every contract. */
const RATE_LIMIT = { requests_per_hour: 30, records_per_day: 500 };

/** A record field's label: `modified_at` → `Modified at`. */
export function fieldLabel(field: string): string {
  const words = field.split('_').map((w) => (w === 'id' || w === 'url' ? w.toUpperCase() : w));
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A noun's plural, for a kind's label: note → notes, entry → entries. */
function plural(noun: string): string {
  if (/[^aeiou]y$/.test(noun)) return `${noun.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(noun)) return `${noun}es`;
  return `${noun}s`;
}

/** What the owner is asked, said of someone else: "read your notes" → "read their notes". */
function theirs(asks: string): string {
  return asks
    .replace(/\byou're\b/g, "they're")
    .replace(/\byou’re\b/g, 'they’re')
    .replace(/\byours\b/g, 'theirs')
    .replace(/\byour\b/g, 'their')
    .replace(/\byou\b/g, 'them');
}

function kindEntry(kind: Kind, order: number): KindEntry {
  const noun = kind.label.toLowerCase();
  return {
    id: kind.id,
    // As Envoy's kinds are named in the apps' lists: Notes, as Documents.
    display_name: kind.label.charAt(0).toUpperCase() + plural(kind.label).slice(1),
    symbol: 'generic',
    renderer: 'generic',
    noun: { one: noun, other: plural(noun) },
    order,
    fields: Object.fromEntries(Object.keys(kind.record.shape).map((f) => [f, fieldLabel(f)])),
  };
}

/** JSON Schema of a capability's input or output, as the apps read a contract's. */
function schemaOf(schema: z.ZodType, io: 'input' | 'output'): Record<string, unknown> {
  return z.toJSONSchema(schema, { io, unrepresentable: 'any' }) as Record<string, unknown>;
}

/**
 * A contract ref's ID and version, `email.query@1` → `email.query`, `1`: split
 * at its last `@`, since a custom connector's ID starts with one (`@acme/tasks.add@1`).
 */
export function refParts(ref: string): [id: string, version: string | undefined] {
  const at = ref.lastIndexOf('@');
  return at > 0 ? [ref.slice(0, at), ref.slice(at + 1)] : [ref, undefined];
}

/** The catalog entries the plugins add, beside Envoy's; none for what Envoy's catalog has. */
export function pluginCatalog(
  plugins: readonly AnyConnectorPlugin[],
  contract: ClientContract,
  { remember = true }: { remember?: boolean } = {},
): PluginCatalog {
  const out: PluginCatalog = {
    kinds: [],
    capabilities: [],
    connectors: [],
    enabled: [],
    contracts: {},
    served_by: {},
    templates: [],
  };
  const kinds = new Map<string, Kind>(standardKinds.map((k) => [k.id, k]));
  for (const plugin of plugins)
    for (const kind of plugin.connector.defines ?? []) kinds.set(kind.id, kind);

  for (const { connector } of plugins) {
    for (const kindId of connector.kinds) {
      const { slug, name } = contract.service(connector, kindId);
      if (OFF_IN_ENVOY.has(slug) && !out.enabled.includes(slug)) out.enabled.push(slug);
      if (!KNOWN_CONNECTORS.has(slug) && !out.connectors.some((c) => c.slug === slug))
        out.connectors.push({
          slug,
          kind: kindId,
          provider: connector.id,
          display_name: name,
          availability: 'enabled',
          platforms: ['android', 'apple', 'web'],
          connect: deviceOf(connector) ? 'device' : 'oauth',
        });
      const kind = kinds.get(kindId);
      if (kind && !KNOWN_KINDS.has(kindId) && !out.kinds.some((k) => k.id === kindId))
        out.kinds.push(kindEntry(kind, FIRST_ORDER + out.kinds.length));
    }

    for (const capability of connector.capabilities) {
      const names = contract.names(capability, connector);
      const refs = contract.templateRefs(capability.id);
      const ref = refs.length ? refs : [names.templateRef];
      const slug = contract.service(connector, capability.kind).slug;
      // A capability running Envoy's contracts is in Envoy's catalog already,
      // but a service Envoy's does not list for it (Outlook Calendar) is added.
      if (ref.every((r) => TEMPLATES.has(r))) {
        for (const one of ref) {
          const [id] = refParts(one);
          const envoys = (catalog.served_by as Record<string, string[]>)[id] ?? [];
          const served = (out.served_by[id] ??= []);
          if (!envoys.includes(slug) && !served.includes(slug)) served.push(slug);
          if (!served.length) delete out.served_by[id];
        }
        continue;
      }
      const read = capability.effect === 'read';
      for (const one of ref) {
        const [id] = refParts(one);
        out.contracts[id] = capability.id;
        const served = (out.served_by[id] ??= []);
        if (!served.includes(slug)) served.push(slug);
      }
      const { approval } = capability;
      const rule = approval.rule;
      const kind = kinds.get(capability.kind);
      for (const one of ref) {
        if (TEMPLATES.has(one) || out.templates.some((t) => t.ref === one)) continue;
        const [slugOf, version = '1'] = refParts(one);
        const record = kind ? Object.keys(kind.record.shape) : [];
        out.templates.push({
          id: '',
          slug: slugOf,
          version: Number(version) || 1,
          ref: one,
          name: one === names.templateRef ? names.templateName : capability.title,
          description: capability.description,
          param_schema: schemaOf(capability.input, 'input'),
          tool: capability.toolName,
          operation: capability.id,
          output_schema: schemaOf(capability.output, 'output'),
          effect: read ? 'read' : 'mutation',
          guardrails: read ? { before_release: 'optional' } : { before_mutation: 'optional' },
          returned_fields: read
            ? [...(record.includes('id') ? ['id'] : []), ...(kind ? Object.keys(kind.parts) : [])]
            : Object.keys(capability.output.shape),
          narrowable_params: [],
          max_data_window_days: rule.match === 'window' ? rule.maxDays : null,
          max_validity_days: approval.maxDays ?? 3650,
          default_rate_limit: RATE_LIMIT,
        });
      }

      // A capability ID Envoy's catalog has keeps Envoy's words.
      if (KNOWN_CAPABILITIES.has(capability.id)) continue;
      const known = out.capabilities.find((c) => c.id === capability.id);
      if (known) {
        if (!known.connectors.includes(slug)) known.connectors.push(slug);
        for (const option of optionsOf(capability, slug)) {
          const options = (known.options ??= []);
          const same = options.find((o) => o.name === option.name);
          if (!same) options.push(option);
          else if (!same.connectors.includes(slug)) same.connectors.push(slug);
        }
        continue;
      }
      const options = optionsOf(capability, slug);

      const asks = approval.asks.replace(/^wants to /, '');
      const noun = kind ? kindEntry(kind, 0).noun : { one: 'record', other: 'records' };
      out.capabilities.push({
        id: capability.id,
        kind: capability.kind,
        title: capability.title,
        effect: read ? 'read' : 'mutation',
        pagination: Boolean(capability.list?.cursor),
        connectors: [slug],
        renderer: 'generic',
        mcp: { tool: capability.toolName },
        ...(options.length ? { options } : {}),
        present: {
          purpose: approval.purpose,
          asks,
          theirs: theirs(asks),
          name: capability.title,
          ...(read
            ? {
                done: {
                  none: `read no ${noun.other}`,
                  one: `read 1 ${noun.one}`,
                  other: `read {count} ${noun.other}`,
                },
                done_theirs: {
                  none: `read no ${noun.other}`,
                  one: `read 1 ${noun.one}`,
                  other: `read {count} ${noun.other}`,
                },
                shared: { one: `shared 1 ${noun.one}`, other: `shared {count} ${noun.other}` },
              }
            : { review: approval.asks }),
        },
      });
    }
  }
  if (remember) rememberTemplates(out.templates as unknown as TemplateOut[]);
  return out;
}

/**
 * How the card draws a result of a capability the plugins added
 * (`_meta["ai.embassys/presentation"]`): its catalog entry, its kind's and
 * the services of the accounts it came from. Undefined for a capability
 * Envoy's catalog has, which the card draws by its operation.
 */
export function presentationOf(
  contract: ClientContract,
  capabilityId: string,
  connectors: string[],
): Record<string, unknown> | undefined {
  const added = contract.catalog;
  const capability = added.capabilities.find((c) => c.id === capabilityId);
  if (!capability) return undefined;
  const kind =
    added.kinds.find((k) => k.id === capability.kind) ??
    catalog.kinds.find((k) => k.id === capability.kind) ??
    null;
  const services: Record<string, unknown> = {};
  for (const id of new Set(connectors)) {
    const slug = contract.slugOf(id, capability.kind);
    const entry =
      added.connectors.find((c) => c.slug === slug) ??
      catalog.connectors.find((c) => c.slug === slug);
    if (entry) services[slug] = entry;
  }
  const { id, kind: kindId, title, effect, renderer, present } = capability;
  return {
    capability: { id, kind: kindId, title, effect, renderer, present },
    kind,
    connectors: services,
  };
}
