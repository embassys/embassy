/**
 * A connector as a server takes it (D109): the connector itself, plus what
 * the server needs to set it up without naming it anywhere. A deployment adds
 * one by passing it to `createEmbassy` (`connectors`) and, when the server is
 * headless, to `settingsFromEnv`; nothing else changes.
 *
 * - The connector's `settings` schema is what the admin saves on the guide
 *   and a headless deployment sets in its environment. It is an object; a
 *   field made with `secret()` is sealed in the settings row, never shown
 *   again, and kept when the admin leaves it empty.
 * - `setupGuide`: the admin's guide (steps in the provider's console, the
 *   fields to paste, a check). Without one the admin page does not list it.
 * - `env`: the prefix of its headless variables, each field's name in
 *   capitals after it: `EMBASSY_GOOGLE_` gives `EMBASSY_GOOGLE_CLIENT_ID`.
 * - `clientContract`: the names the client API (docs/compatibility.md) gives its kinds
 *   of data and its capabilities. The SDK's own contracts (email, calendar,
 *   documents) bring theirs; a capability nobody names is called by its ID.
 */
import * as z from 'zod';
import type { ConnectorAuth, ConnectorDefinition, ConnectorSetup } from './connector.ts';
import { calendarClientNames } from './contracts/calendar.ts';
import { docsClientNames } from './contracts/docs.ts';
import { emailClientNames } from './contracts/email.ts';
import { tasksClientNames } from './contracts/tasks.ts';
import type { KindId } from './kinds.ts';

/** The client API's names for the SDK's own contracts, which every connector serving one gets. */
const STANDARD_NAMES: Record<string, ClientCapabilityNames> = {
  ...calendarClientNames,
  ...emailClientNames,
  ...docsClientNames,
  ...tasksClientNames,
};

/** Schemas `secret()` marked. */
const SECRETS = new WeakSet<z.ZodType>();

/**
 * Marks a settings field as a secret: sealed in the settings row, never sent
 * back to the admin page, and kept when the admin saves the form without it.
 */
export function secret<T extends z.ZodType>(schema: T): T {
  SECRETS.add(schema);
  return schema;
}

/** A schema without what wraps it: optional, nullable, a default, readonly. */
function unwrapped(schema: z.ZodType): z.ZodType[] {
  const layers = [schema];
  for (;;) {
    const def = layers.at(-1)!._zod.def as { innerType?: z.ZodType };
    if (!def.innerType) return layers;
    layers.push(def.innerType);
  }
}

/** Whether `secret()` marked this field, or what it wraps. */
export function isSecret(schema: z.ZodType): boolean {
  return unwrapped(schema).some((layer) => SECRETS.has(layer));
}

/** A contract of the client API, such as `calendar.read@1`, and its name there. */
export interface ClientTemplate {
  /** `contract_id@version`, the ref the apps send back. */
  ref: string;
  name: string;
}

/** What the client API calls one capability, and its inputs. */
export interface ClientCapabilityNames {
  /** The contract the capability runs. */
  template?: ClientTemplate;
  /**
   * One contract per value of an input, when one capability runs several:
   * Embassy's `docs.write` runs the client API's `docs.create@1`, `docs.append@1`…
   * by its `action`. A value not listed takes `template`.
   */
  byInput?: { input: string; templates: Record<string, ClientTemplate> };
  /** Inputs the client API names otherwise, as `{ input: param }`: `{ query_search: 'query' }`. */
  params?: Record<string, string>;
  /** A time range the client API sends as `window: {start, end}`, by the inputs it fills. */
  window?: { from: string; to: string };
}

/** The client API's names for a connector: one entry per kind of data, and its capabilities. */
export interface ClientContractNames {
  /**
   * Each kind of data as the client API's connector: its slug, which also
   * names the service an admin turns off (`google_gmail`), and its name
   * (`Gmail`). A kind left out is `<connector>_<kind>`, named as the connector.
   */
  services?: Partial<Record<KindId, { slug: string; name: string }>>;
  /**
   * By capability ID. One left out runs `<id>@1`, named by its title. Two
   * connectors serving one capability must name it the same.
   */
  capabilities?: Record<string, ClientCapabilityNames>;
}

/** The admin's guide to a connector's settings: the provider's steps, then the fields to paste. */
export interface SetupGuide extends ConnectorSetup {
  /**
   * The settings fields the admin pastes, in order; secrets as passwords.
   * `step` is the step to open again when the value is refused.
   */
  fields: { name: string; label: string; step?: string }[];
  /** What the admin saves, in their words: `client`, `API key`. `settings` when left out. */
  noun?: string;
  /**
   * The field holding the day (`YYYY-MM-DD`) something the admin pasted stops
   * working, such as a client secret, and what it is in their words: the
   * admin page's Needs you warns a month before.
   */
  expires?: { field: string; what: string };
}

/**
 * A connector and what the server needs to offer it (D109). `Settings` is
 * the connector's settings; its schema must be an object.
 */
export interface ConnectorPlugin<
  Settings = unknown,
  Auth extends ConnectorAuth<Settings> = ConnectorAuth<Settings>,
> {
  connector: ConnectorDefinition<Settings, Auth>;
  /** The admin's guide; without one the admin page does not list the connector. */
  setupGuide?: SetupGuide;
  /**
   * The prefix of its headless variables (D66), such as `EMBASSY_GOOGLE_`: a
   * field `clientId` is set by `EMBASSY_GOOGLE_CLIENT_ID`. Without one, a
   * headless server never configures it.
   */
  env?: string;
  clientContract?: ClientContractNames;
}

/**
 * Any plugin, whatever its settings: what a list of plugins holds. Its
 * connector is read only through what every connector has.
 */
export type AnyConnectorPlugin = ConnectorPlugin<never, ConnectorAuth<never>>;

/** One field of a plugin's settings. */
export interface SettingsField {
  name: string;
  schema: z.ZodType;
  secret: boolean;
  /** Its headless variable, when the plugin has a prefix. */
  env: string | null;
}

/** `clientId` as `CLIENT_ID`. */
export function envName(field: string): string {
  return field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

/** The fields of a plugin's settings, in the schema's order; refuses a schema that is not an object. */
export function settingsFields(plugin: AnyConnectorPlugin | ConnectorPlugin): SettingsField[] {
  const schema = plugin.connector.settings as z.ZodType;
  if (!(schema instanceof z.ZodObject))
    throw new Error(`connector ${plugin.connector.id}: its settings must be an object schema`);
  return Object.entries(schema.shape as Record<string, z.ZodType>).map(([name, field]) => ({
    name,
    schema: field,
    secret: isSecret(field),
    env: plugin.env ? `${plugin.env}${envName(name)}` : null,
  }));
}

/** Whether the settings schema asks nothing of the admin: every field optional, or none. */
export function needsNoSettings(plugin: AnyConnectorPlugin | ConnectorPlugin): boolean {
  return (plugin.connector.settings as z.ZodType).safeParse({}).success;
}

/**
 * Declares a plugin; a typed identity function that checks what can be
 * checked at once: an object settings schema, guide fields that are settings
 * fields, a well-formed variable prefix, and client names only for the
 * connector's own kinds and capabilities.
 */
export function defineConnectorPlugin<Settings, Auth extends ConnectorAuth<Settings>>(
  plugin: ConnectorPlugin<Settings, Auth>,
): ConnectorPlugin<Settings, Auth> {
  const { connector } = plugin;
  const fields = settingsFields(plugin as unknown as ConnectorPlugin).map((f) => f.name);
  for (const field of plugin.setupGuide?.fields ?? [])
    if (!fields.includes(field.name))
      throw new Error(
        `connector ${connector.id}: the guide's field ${field.name} is not one of its settings`,
      );
  if (plugin.env !== undefined && !/^[A-Z][A-Z0-9_]*_$/.test(plugin.env))
    throw new Error(
      `connector ${connector.id}: env must be capitals ending in _, such as EMBASSY_NOTES_`,
    );
  for (const kind of Object.keys(plugin.clientContract?.services ?? {}))
    if (!connector.kinds.includes(kind))
      throw new Error(`connector ${connector.id}: names kind ${kind}, which it does not serve`);
  for (const id of Object.keys(plugin.clientContract?.capabilities ?? {}))
    if (!connector.capabilities.some((c) => c.id === id))
      throw new Error(`connector ${connector.id}: names ${id}, which it does not serve`);
  // The SDK's own contracts keep the client API's names whichever connector serves them.
  const standard: Record<string, ClientCapabilityNames> = {};
  for (const { id } of connector.capabilities) {
    const names = STANDARD_NAMES[id];
    if (names) standard[id] = names;
  }
  if (!Object.keys(standard).length) return plugin;
  return {
    ...plugin,
    clientContract: {
      ...plugin.clientContract,
      capabilities: { ...standard, ...plugin.clientContract?.capabilities },
    },
  };
}
