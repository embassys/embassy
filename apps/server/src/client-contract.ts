/**
 * The names the client API gives what a permission covers:
 * `template_ref`, `template_name`, `connector_slug` and
 * `connector_display_name` on requests, grants and the access list, the
 * service slugs an admin turns off, and the `params` of a permission or share
 * link. The Embassys apps show and send back these values, so they stay as
 * the apps know them (docs/compatibility.md).
 *
 * Each connector plugin declares its own (`ConnectorPlugin.clientContract`,
 * D109): Google's say `read_email` runs the client API's `email.query@1` on
 * `google_gmail`. This module reads them from the plugins; it names no
 * connector. A capability or kind no plugin names gets names in the same
 * shape: the capability ID at version 1 and its title, and the connector ID
 * and kind joined by `_`. The functions this module had before connector
 * plugins are kept at the end, for the default connectors.
 *
 * A contract's name is in `contracts/catalog/templates.json`; a connector's
 * slug and name are in `contracts/catalog/connectors.json`.
 */
import {
  deviceOf,
  type AnyConnectorPlugin,
  type ClientCapabilityNames,
  type ClientTemplate,
  type ConnectorDefinition,
} from '@embassys/connector-sdk';
import type { CustomSettings } from '@embassys/connector-manifest';
import { defaultConnectors } from './connectors.ts';
import {
  pluginCatalog,
  refParts,
  type PluginCatalog,
  type TemplateEntry,
} from './plugin-catalog.ts';
import type { PermissionTerms } from '@embassys/storage';

export interface ClientNames {
  /** `contract_id@contract_version`, the ref the apps send back. */
  templateRef: string;
  templateName: string;
  connectorSlug: string;
  connectorDisplayName: string;
}

/** What `names` reads from a capability. */
export interface CapabilityNames {
  id: string;
  kind: string;
  title: string;
}

/** What `names` reads from a connector. */
export interface ConnectorNames {
  id: string;
  displayName: string;
}

/** A permission's approved inputs, when its terms hold them (an `exact` rule). */
export function termsInput(terms: PermissionTerms): Record<string, unknown> | undefined {
  return terms.inputs;
}

/** The client API's names, from every plugin a server offers; refuses two plugins that disagree. */
export class ClientContract {
  /** The plugins the server was made with, without a build's custom connectors. */
  private readonly own: readonly AnyConnectorPlugin[];
  private readonly plugins: readonly AnyConnectorPlugin[];
  /** The contracts made for the unlisted connectors' capabilities, by ref, with the connector of each. */
  private readonly unlisted = new Map<string, { template: TemplateEntry; connectorId: string }>();
  private readonly capabilities = new Map<string, ClientCapabilityNames>();
  /** By `connector/kind`. */
  private readonly services = new Map<string, { slug: string; name: string }>();

  private readonly added: PluginCatalog;

  /**
   * `unlisted` are connectors named like the plugins but left out of the apps'
   * public catalog: a build's custom connectors (D208), whose contracts only
   * the people who may use them are given (`unlistedTemplate`).
   */
  constructor(
    plugins: readonly AnyConnectorPlugin[],
    unlisted: readonly ConnectorDefinition<CustomSettings>[] = [],
  ) {
    const extra = unlisted.map((connector) => ({ connector }) as AnyConnectorPlugin);
    this.own = plugins;
    this.plugins = [...plugins, ...extra];
    const slugs = new Map<string, string>();
    for (const plugin of this.plugins) {
      const { id } = plugin.connector;
      const names = plugin.clientContract ?? {};
      for (const kind of plugin.connector.kinds) {
        const service = this.service(plugin.connector, kind, names.services?.[kind]);
        const other = slugs.get(service.slug);
        if (other) throw new Error(`connector ${id}: service ${service.slug} is ${other}'s too`);
        slugs.set(service.slug, id);
        this.services.set(`${id}/${kind}`, service);
      }
      for (const [capability, given] of Object.entries(names.capabilities ?? {})) {
        const known = this.capabilities.get(capability);
        if (known && JSON.stringify(known) !== JSON.stringify(given))
          throw new Error(
            `connector ${id} names ${capability} otherwise than a connector already serving it`,
          );
        this.capabilities.set(capability, given);
      }
    }
    // Made now, so a contract made for a plugin is known before the apps ask for it.
    this.added = pluginCatalog(this.own, this);
    for (const plugin of extra)
      for (const template of pluginCatalog([plugin], this, { remember: false }).templates)
        this.unlisted.set(template.ref, { template, connectorId: plugin.connector.id });
  }

  /** These names with a build's custom connectors known too, replacing any it had. */
  withUnlisted(definitions: readonly ConnectorDefinition<CustomSettings>[]): ClientContract {
    return definitions.length ? new ClientContract(this.own, definitions) : this;
  }

  /** The contract made for an unlisted connector's capability, and that connector, or undefined. */
  unlistedTemplate(ref: string): { template: TemplateEntry; connectorId: string } | undefined {
    return this.unlisted.get(ref);
  }

  /**
   * What the plugins add to the apps' catalog: their kinds, capabilities,
   * services and contracts that Envoy's catalog has not got (D154).
   */
  get catalog(): PluginCatalog {
    return this.added;
  }

  /**
   * The client API's connector for one kind of data on a connector, such as
   * Gmail for a Google account's email, which the apps show as its own connection.
   */
  service(
    connector: ConnectorNames,
    kind: string,
    given = this.services.get(`${connector.id}/${kind}`),
  ): { slug: string; name: string } {
    return given ?? { slug: `${connector.id}_${kind}`, name: connector.displayName };
  }

  /** The service slug for one kind of data on a connector known by its ID. */
  slugOf(connectorId: string, kind: string): string {
    return this.service({ id: connectorId, displayName: connectorId }, kind).slug;
  }

  /** The contract a capability runs for this input: by the input that picks one, else its own. */
  private template(
    capabilityId: string,
    input?: Record<string, unknown>,
  ): ClientTemplate | undefined {
    const names = this.capabilities.get(capabilityId);
    const by = names?.byInput;
    const value = by ? input?.[by.input] : undefined;
    return (by && typeof value === 'string' ? by.templates[value] : undefined) ?? names?.template;
  }

  /** The client API's names for a capability served by a connector. */
  names(
    capability: CapabilityNames,
    connector: ConnectorNames,
    input?: Record<string, unknown>,
  ): ClientNames {
    const template = this.template(capability.id, input);
    const { slug, name } = this.service(connector, capability.kind);
    return {
      templateRef: template?.ref ?? `${capability.id}@1`,
      templateName: template?.name ?? capability.title,
      connectorSlug: slug,
      connectorDisplayName: name,
    };
  }

  /**
   * `names` for a stored capability ID and, when known, the connector it ran
   * on; otherwise the first connector offering it, a provider's before a
   * device. A capability no connector offers any more keeps its ID as its name.
   */
  namesIn(
    capabilityId: string,
    connectorId?: string | null,
    input?: Record<string, unknown>,
  ): ClientNames {
    const connectors = this.plugins.map((plugin) => plugin.connector);
    const offers = (d: (typeof connectors)[number]) =>
      d.capabilities.some((c) => c.id === capabilityId);
    const connector =
      connectors.find((d) => d.id === connectorId && offers(d)) ??
      connectors.find((d) => offers(d) && !deviceOf(d)) ??
      connectors.find(offers);
    const capability = connector?.capabilities.find((c) => c.id === capabilityId) ?? {
      id: capabilityId,
      kind: capabilityId.split('.')[0]!,
      title: capabilityId,
    };
    return this.names(
      capability,
      connector ?? { id: connectorId ?? 'unknown', displayName: connectorId ?? capabilityId },
      input,
    );
  }

  /** Every contract a capability can run: one, or one per value of the input that picks it. */
  templateRefs(capabilityId: string): string[] {
    const names = this.capabilities.get(capabilityId);
    const byInput = Object.values(names?.byInput?.templates ?? {}).map((t) => t.ref);
    if (byInput.length) return byInput;
    return names?.template ? [names.template.ref] : [];
  }

  /** The capability whose contract a ref names (`email.query@1`, or `email.query`), or null. */
  capabilityOfTemplate(ref: string): string | null {
    const [id, version] = refParts(ref);
    for (const [capability, names] of this.capabilities) {
      if (!names.template) continue;
      const [tid, tversion] = refParts(names.template.ref);
      if (tid === id && (version === undefined || version === tversion)) return capability;
    }
    return null;
  }

  /** A permission's approved inputs under the client API's names, as its `params`. */
  params(capabilityId: string, inputs: Record<string, unknown>): Record<string, unknown> {
    const names = this.capabilities.get(capabilityId)?.params ?? {};
    return Object.fromEntries(Object.entries(inputs).map(([k, v]) => [names[k] ?? k, v]));
  }

  /** A capability's inputs from the client API's params for its contract: the inverse of `linkParams`. */
  inputOfParams(capabilityId: string, params: Record<string, unknown>): Record<string, unknown> {
    const declared = this.capabilities.get(capabilityId);
    const names = Object.fromEntries(
      Object.entries(declared?.params ?? {}).map(([input, param]) => [param, input]),
    );
    const window = declared?.window;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) {
      if (window && key === 'window' && value && typeof value === 'object') {
        const range = value as Record<string, unknown>;
        out[window.from] = range.start;
        out[window.to] = range.end;
      } else out[names[key] ?? key] = value;
    }
    return out;
  }

  /** The client API's params for a share link's inputs: a time range as `window`, a search as `query`. */
  linkParams(capabilityId: string, input: Record<string, unknown>): Record<string, unknown> {
    const window = this.capabilities.get(capabilityId)?.window;
    if (!window) return this.params(capabilityId, input);
    const { [window.from]: start, [window.to]: end, ...rest } = input;
    return { window: { start, end }, ...this.params(capabilityId, rest) };
  }
}

let defaults: ClientContract | undefined;

/** The names of `defaultConnectors()`, made once: for code outside a server, such as an importer. */
export function defaultClientContract(): ClientContract {
  return (defaults ??= new ClientContract(defaultConnectors()));
}

/** `ClientNames`, by its name before connector plugins. */
export type EnvoyNames = ClientNames;

// The functions from before connector plugins, for the default connectors (D111); a server uses its own `ClientContract`.
export const envoyNames = (
  capability: CapabilityNames,
  connector: ConnectorNames,
  input?: Record<string, unknown>,
): ClientNames => defaultClientContract().names(capability, connector, input);
export const envoyConnector = (connector: ConnectorNames, kind: string) =>
  defaultClientContract().service(connector, kind);
export const envoyParams = (capabilityId: string, inputs: Record<string, unknown>) =>
  defaultClientContract().params(capabilityId, inputs);
export const inputOfParams = (capabilityId: string, params: Record<string, unknown>) =>
  defaultClientContract().inputOfParams(capabilityId, params);
export const linkParams = (capabilityId: string, input: Record<string, unknown>) =>
  defaultClientContract().linkParams(capabilityId, input);
export const templateRefs = (capabilityId: string) =>
  defaultClientContract().templateRefs(capabilityId);
export const capabilityOfTemplate = (ref: string) =>
  defaultClientContract().capabilityOfTemplate(ref);
