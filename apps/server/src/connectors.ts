/**
 * The connectors a server offers (D109): plugins, each a connector with its
 * settings, setup guide, headless variables and client API names. A
 * deployment passes its own list to `createEmbassy` (`connectors`)
 * and, when it is headless, to `settingsFromEnv`; left out, the server offers
 * `defaultConnectors()`. This is the one place the server names a connector.
 *
 * Each settings row registers every plugin (`registerConnectors`): with the
 * settings the admin or the deployment saved; through the deployment's
 * credential broker when it has one for the connector and nothing is saved
 * (D104); with no settings when it needs none (an owner's device); otherwise
 * only offered, so its tools answer `not_connected` until it is set up.
 */
import { deviceCalendarPlugin, deviceLocationPlugin } from '@embassys/connector-device';
import { googlePlugin } from '@embassys/connector-google';
import { microsoftPlugin } from '@embassys/connector-microsoft';
import { todoistPlugin } from '@embassys/connector-todoist';
import {
  needsNoSettings,
  settingsFields,
  type AnyConnectorPlugin,
  type ConnectorDefinition,
  type ConnectorPlugin,
  type ConnectorRegistry,
  type SettingsField,
} from '@embassys/connector-sdk';
import type { CredentialBrokers } from '@embassys/core';
import { messageOf, type Log } from './log.ts';

/** What a server offers unless its deployment says otherwise: Google, Microsoft, Todoist and the owner's phone. */
export function defaultConnectors(): AnyConnectorPlugin[] {
  return [
    googlePlugin,
    microsoftPlugin,
    todoistPlugin,
    deviceLocationPlugin,
    deviceCalendarPlugin,
  ] as AnyConnectorPlugin[];
}

/** A list of plugins, checked once: one per connector ID, one per variable prefix. */
export class ConnectorPlugins {
  readonly list: readonly AnyConnectorPlugin[];
  private readonly byId = new Map<string, AnyConnectorPlugin>();
  private readonly fieldsById = new Map<string, SettingsField[]>();

  constructor(plugins: readonly (AnyConnectorPlugin | ConnectorPlugin)[]) {
    this.list = plugins as readonly AnyConnectorPlugin[];
    const prefixes = new Set<string>();
    for (const plugin of this.list) {
      const { id } = plugin.connector;
      if (this.byId.has(id)) throw new Error(`connector ${id} is given twice`);
      this.byId.set(id, plugin);
      this.fieldsById.set(id, settingsFields(plugin));
      if (plugin.env) {
        for (const other of prefixes)
          if (plugin.env.startsWith(other) || other.startsWith(plugin.env))
            throw new Error(
              `connector ${id}: its variables' prefix ${plugin.env} overlaps ${other}`,
            );
        prefixes.add(plugin.env);
      }
    }
  }

  get(id: string): AnyConnectorPlugin | undefined {
    return this.byId.get(id);
  }

  /** The fields of a connector's settings; none for one not given. */
  fields(id: string): SettingsField[] {
    return this.fieldsById.get(id) ?? [];
  }

  /** A connector the admin sets up on the server: one with a guide. */
  guided(id: string): AnyConnectorPlugin | undefined {
    const plugin = this.byId.get(id);
    return plugin?.setupGuide ? plugin : undefined;
  }

  /** Every connector's headless variable, by the plugin's prefix (D66). */
  variables(): string[] {
    return this.list.flatMap((plugin) =>
      this.fields(plugin.connector.id).flatMap((field) => (field.env ? [field.env] : [])),
    );
  }

  /** The IDs of the connectors a headless deployment sets with variables. */
  configuredByEnv(): string[] {
    return this.list.filter((plugin) => plugin.env).map((plugin) => plugin.connector.id);
  }
}

/** Registers every plugin for one settings row; see the module comment for how. */
export function registerConnectors(
  registry: ConnectorRegistry,
  plugins: ConnectorPlugins,
  saved: Readonly<Record<string, { settings: Record<string, unknown> }>>,
  credentials: CredentialBrokers | undefined,
  log: Log,
): void {
  for (const plugin of plugins.list) {
    const definition = plugin.connector as unknown as ConnectorDefinition<unknown>;
    const settings = saved[definition.id]?.settings;
    if (settings) {
      try {
        registry.add(definition, settings);
        continue;
      } catch (failure) {
        // Saved settings its schema no longer takes: offered, so the server still starts.
        log.error('connector.misconfigured', {
          connector: definition.id,
          message: messageOf(failure),
        });
      }
    } else if (credentials?.[definition.id]) {
      registry.brokered(definition);
      continue;
    } else if (needsNoSettings(plugin)) {
      registry.add(definition, {});
      continue;
    }
    registry.offer(definition);
  }
}
