/**
 * What the admin API's routes share (D40): saving a settings change, and the
 * connectors the admin sets up: those whose plugin has a guide (D109). Every route under `/v1/admin` is for admins
 * only (`requireAdmin`) and answers JSON; a refusal carries the message the
 * page shows (`adminError`), and `details.redo` the guide's step to redo.
 */
import type { AdminResult, AdminService, AdminSetting } from '@embassys/contracts';
import type {
  AnyConnectorPlugin,
  ConnectorDefinition,
  KindId,
  SetupGuide,
} from '@embassys/connector-sdk';
import type { Context } from 'hono';
import { adminError } from '../../errors.ts';
import type { Services } from '../../services.ts';
import { SettingsConflict, type ServerSettings } from '../../settings.ts';

/** Saves a settings change; the next request is served by the server rebuilt for it. */
export async function saveSettings(
  { settings, loaded }: Pick<Services, 'settings' | 'loaded'>,
  c: Context,
  change: (current: ServerSettings) => ServerSettings | Promise<ServerSettings>,
  notice: string,
  address?: string,
): Promise<Response> {
  try {
    await settings.update(loaded, change);
  } catch (failure) {
    if (failure instanceof SettingsConflict) throw adminError(409, failure.message);
    throw failure;
  }
  return c.json({ notice, ...(address ? { address } : {}) } satisfies AdminResult);
}

/** A connector by its id, as registered. */
export function definitionOf(
  { registry }: Pick<Services, 'registry'>,
  id: string,
): ConnectorDefinition<unknown> | undefined {
  return registry.definitions().find((definition) => definition.id === id);
}

/** A connector the admin sets up on the server: one whose plugin has a guide. */
export function guided(
  { plugins }: Pick<Services, 'plugins'>,
  id: string,
): (AnyConnectorPlugin & { setupGuide: SetupGuide }) | undefined {
  return plugins.guided(id) as (AnyConnectorPlugin & { setupGuide: SetupGuide }) | undefined;
}

/**
 * The settings the admin saved for a connector as the guide labels them,
 * without its secrets; null before any are saved.
 */
export function savedOf(
  { value, plugins }: Pick<Services, 'value' | 'plugins'>,
  id: string,
): AdminSetting[] | null {
  const saved = value.connectors[id]?.settings;
  const guide = plugins.guided(id)?.setupGuide;
  if (!saved || !guide) return null;
  const secrets = new Set(
    plugins
      .fields(id)
      .filter((f) => f.secret)
      .map((f) => f.name),
  );
  return guide.fields.flatMap(({ name, label }) => {
    const shown = saved[name];
    const text = shownText(shown);
    return !secrets.has(name) && text !== null ? [{ label, value: text }] : [];
  });
}

/** When something the admin pasted stops working, by the guide's `expires`; null without a day. */
export function expiresOf(
  { value, plugins }: Pick<Services, 'value' | 'plugins'>,
  id: string,
): { what: string; on: string } | null {
  const expires = plugins.guided(id)?.setupGuide?.expires;
  const on = expires && value.connectors[id]?.settings?.[expires.field];
  return expires && typeof on === 'string' && on ? { what: expires.what, on } : null;
}

/** A saved setting as the admin page shows it; null when there is none. */
export function shownText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Each kind of data a connector serves, by its client API slug and name, and whether the admin left it on. */
export function servicesOf(
  { off, contract }: Pick<Services, 'off' | 'contract'>,
  definition: { id: string; displayName: string; kinds: readonly KindId[] },
): AdminService[] {
  return definition.kinds.map((kind) => {
    const { slug, name } = contract.service(definition, kind);
    return { slug, name, on: !off.has(slug) };
  });
}
