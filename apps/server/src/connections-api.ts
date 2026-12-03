/**
 * An owner's connected accounts in the client API's shapes: `/v1/connections`
 * (`ConnectionOut`). The apps expect one connection per product, so each kind
 * of data on an Embassy connection (a
 * Google account's calendar, email and documents) is its own connection here,
 * with its own id. Disconnecting one pauses only the permissions that use it.
 * The routes are in `./routes/connections.ts`.
 */
import { isCustomId } from './custom-connectors.ts';
import type { AssistantState, Id, ToolSetting } from '@embassys/storage';
import {
  autoOffered,
  defaultOf,
  SERVICE_OFF_MESSAGE,
  toolsOf,
  type Connections,
  type OwnedProduct,
  type Tool,
} from '@embassys/core';
import {
  deviceOf,
  oauthOf,
  windowDays,
  type ConnectorDefinition,
  type ConnectorRegistry,
  type KindId,
  type WindowField,
} from '@embassys/connector-sdk';
import type { Context } from 'hono';
import * as z from 'zod';
import { ApiError, apiError, stableUuid } from './api.ts';
import { catalogId } from './catalog.ts';
import type { ClientContract } from './client-contract.ts';
import { accountStatus } from './permission-api.ts';

/** One kind of data on one of the owner's connections, as the apps know it. */
export interface ProductView extends OwnedProduct {
  /** The id the apps know it by. */
  id: string;
  /** The catalog's id for the kind of connector, shared by every account of it. */
  connectorId: string;
  slug: string;
  name: string;
  /** One of the owner's own devices, connected and named on it, rather than a provider's account. */
  device: boolean;
  /** What its records' time is, when its searches can keep to a window (D249); null when they cannot. */
  windowField: WindowField | null;
  /** What an agent can do with it (D263), as its account's own connector has it. */
  tools: Tool[];
}

/** What a connector's reads of one kind keep to a window by (D249): their records' time, or null. */
export function windowFieldOf(
  definition: Pick<ConnectorDefinition<unknown>, 'capabilities'> | undefined,
  kind: string,
): WindowField | null {
  const read = definition?.capabilities.find(
    (c) => c.kind === kind && c.effect === 'read' && c.window,
  );
  return read?.window?.field ?? null;
}

/** The client API's `ToolStateIn` (D263): a state, or null for the default; `auto` where offered (D264). */
export const toolStateBody = z.strictObject({
  state: z.enum(['allowed', 'auto', 'ask', 'blocked']).nullable(),
});

/** What a tool can be set to, in the order the apps offer them: Auto only where the server offers it (D264). */
export function toolChoices(tool: Pick<Tool, 'kind'>, autoOn: boolean): AssistantState[] {
  return autoOn && autoOffered(tool)
    ? ['allowed', 'auto', 'ask', 'blocked']
    : ['allowed', 'ask', 'blocked'];
}

/** A tool's setting as it applies: Auto asks each time while the server does not offer it (D264). */
export function shownState(state: AssistantState, autoOn: boolean): AssistantState {
  return state === 'auto' && !autoOn ? 'ask' : state;
}

/** Refuses Auto for a tool or a server that does not offer it (D264). */
export function checkAuto(
  state: AssistantState | null,
  tool: Pick<Tool, 'kind'>,
  autoOn: boolean,
): void {
  if (state === 'auto' && !toolChoices(tool, autoOn).includes('auto'))
    throw new ApiError(
      422,
      'auto_unavailable',
      autoOn ? 'Auto covers only email and calendar tools' : 'Auto is off on this server',
    );
}

/** The header the Embassys phone apps name their install in (docs/compatibility.md). */
const INSTALL_HEADER = 'x-envoy-install';

/** The calling app's install ID, lowercased, or null when absent or not a UUID. */
export function installId(c: Context): string | null {
  const value = c.req.header(INSTALL_HEADER)?.trim().toLowerCase();
  return value && z.uuid().safeParse(value).success ? value : null;
}

/** How long a device's name may be, after collapsing spaces. */
const NAME_MAX = 60;

/** A device's name as stored, or null when it is empty or too long. */
export function deviceName(value: string): string | null {
  const name = value.split(/\s+/).filter(Boolean).join(' ');
  return name.length >= 1 && name.length <= NAME_MAX ? name : null;
}

/** The client API's refusal of a device name: 422 `name_invalid`. */
export function nameInvalid(c: Context): Response {
  return apiError(c, 422, 'name_invalid', `name this device in 1 to ${NAME_MAX} characters`);
}

/** The id the apps know one kind of data on a connection by. */
export function envoyConnectionId(connectionId: Id<'connection'>, slug: string): Promise<string> {
  return stableUuid('connection', connectionId, slug);
}

/** The id the apps know a kind of data just connected by. */
export async function productId(
  { registry, contract }: { registry: ConnectorRegistry; contract: ClientContract },
  done: { connection: { id: Id<'connection'>; connector: string }; kinds: KindId[] },
): Promise<string> {
  const { id, connector } = done.connection;
  const definition = registry.definitions().find((d) => d.id === connector);
  const { slug } = contract.service(
    { id: connector, displayName: definition?.displayName ?? connector },
    done.kinds[0]!,
  );
  return envoyConnectionId(id, slug);
}

/** The client API's status for one kind of data: `revoked` once disconnected. */
export function productStatus(view: OwnedProduct): string {
  return view.product.status === 'disconnected' ? 'revoked' : accountStatus(view.connection.status);
}

/** Every kind of data on the owner's connections, with the ids the apps use. */
export async function productViews(
  {
    connections,
    registry,
    contract,
  }: { connections: Connections; registry: ConnectorRegistry; contract: ClientContract },
  ownerId: Id<'user'>,
): Promise<ProductView[]> {
  const definitions = registry.definitions();
  return Promise.all(
    (await connections.products(ownerId)).map(async (owned) => {
      const definition = definitions.find((d) => d.id === owned.connection.connector);
      const { slug, name } = contract.service(
        {
          id: owned.connection.connector,
          displayName: definition?.displayName ?? owned.connection.connector,
        },
        owned.product.kind,
      );
      return {
        ...owned,
        id: await envoyConnectionId(owned.connection.id, slug),
        connectorId: await catalogId(slug),
        slug,
        name,
        device: definition !== undefined && deviceOf(definition) !== null,
        windowField: windowFieldOf(definition, owned.product.kind),
        tools: (definition?.capabilities ?? [])
          .filter((c) => c.kind === owned.product.kind)
          .flatMap(toolsOf),
      };
    }),
  );
}

/**
 * The client API's `ConnectionOut`; `off` holds the slugs the admin turned off,
 * `install` is the calling app's install, which a device of its own is, and
 * `settings` the owner's tool settings (D263).
 */
export function connectionOut(
  view: ProductView,
  off: ReadonlySet<string> = new Set(),
  install: string | null = null,
  settings: readonly ToolSetting[] = [],
  autoOn = false,
) {
  return {
    id: view.id,
    // The backends the apps know: `internal.<kind>` for a device, and for OAuth
    // connectors the one the app approves accounts on.
    backend: view.device ? `internal.${view.product.kind}` : 'composio.sessions',
    can_refresh_identity: false,
    cleanup_pending: false,
    connector_display_name: view.name,
    connector_id: view.connectorId,
    connector_slug: view.slug,
    created_at: view.product.createdAt.toISOString(),
    expires_at: null,
    external_account_label: view.connection.label,
    granted_scopes: view.connection.scopes,
    identity_unavailable: false,
    integration_disabled: off.has(view.slug),
    last_used_at: null,
    status: productStatus(view),
    this_device:
      view.device && install !== null && view.connection.subject === `install:${install}`,
    visible_on_profile: view.product.visibleOnProfile,
    // Embassy's own (D249): the time its searches keep to, as set and as it is today; null when it cannot keep to one.
    search_window: searchWindowOut(view),
    // Embassy's own (D263): each tool and what all the owner's agents get with it.
    tools: toolsOut(view, settings, autoOn),
  };
}

/** The client API's `ToolOut` for each tool of one kind of data on one account (D263). */
export function toolsOut(
  view: Pick<ProductView, 'connection' | 'tools'>,
  settings: readonly ToolSetting[],
  autoOn = false,
) {
  return view.tools.map((tool) => ({
    id: tool.id,
    label: tool.label,
    effect: tool.effect,
    state: shownState(defaultOf(settings, view.connection.id, tool), autoOn),
    default: !settings.some(
      (s) => s.clientId === null && s.connectionId === view.connection.id && s.tool === tool.id,
    ),
    // Embassy's own (D264): what it can be set to.
    choices: toolChoices(tool, autoOn),
  }));
}

/**
 * The client API's `SearchWindowOut`: the ends as set (a day, a period from
 * today, or null) and the days they come to today, and what the window
 * limits (`field`). Null when this kind's searches cannot keep to one.
 */
export function searchWindowOut(
  view: Pick<ProductView, 'product' | 'windowField'>,
  now = new Date(),
) {
  if (!view.windowField) return null;
  const window = view.product.searchWindow ?? { from: null, to: null };
  const days = windowDays(window, now);
  return {
    from: window.from,
    to: window.to,
    from_date: days.from,
    to_date: days.to,
    field: view.windowField,
  };
}

/** The web app's page that finishes connecting, the one place a connection returns to. */
export const APP_CALLBACK = '/app/connections/callback';

/**
 * Starts connecting one kind of data for `userId`: where the browser goes.
 * The provider comes back to this server's own callback, which sends the
 * browser on to the app's callback page with the new connection's id as
 * `session_uri`. A refusal is thrown in the client API's error envelope.
 */
export async function startProduct(
  {
    connections,
    registry,
    contract,
    off,
    publicUrl,
    mayConnect,
  }: {
    connections: Connections;
    registry: ConnectorRegistry;
    contract: ClientContract;
    off: ReadonlySet<string>;
    publicUrl: string;
    mayConnect: (userId: Id<'user'>, connectorId: string) => boolean;
  },
  userId: Id<'user'>,
  { slug, redirectUri, extraScopes }: { slug: string; redirectUri: string; extraScopes: string[] },
): Promise<{ authorization_url: string; state: string; expires_in: number }> {
  if (redirectUri !== `${publicUrl}${APP_CALLBACK}`)
    throw new ApiError(422, 'redirect_uri_not_allowed', 'redirect_uri_not_allowed');
  // A custom connector (D208) is named by its ID and connects every kind it
  // has, as on the web, and only for whoever may connect it (D232).
  if (isCustomId(slug)) {
    const configured = registry.get(slug);
    if (!configured || !mayConnect(userId, slug))
      throw new ApiError(404, 'connector_not_found', `no such connector '${slug}'`);
    if (!oauthOf(configured.definition)) throw new ApiError(422, 'connector_does_not_use_oauth');
    if (extraScopes.length)
      throw new ApiError(422, 'connector_scope_not_allowed', 'connector_scope_not_allowed');
    const begun = await connections.begin(userId, slug, { returnTo: redirectUri });
    return { authorization_url: begun.url, state: begun.state, expires_in: begun.expiresIn };
  }
  const product = registry
    .definitions()
    // A custom connector (D208) is never one of the catalog's services: it is connected by its ID above.
    .filter((definition) => !isCustomId(definition.id))
    .flatMap((definition) =>
      definition.kinds.map((kind) => ({ definition, kind, ...contract.service(definition, kind) })),
    )
    .find((p) => p.slug === slug);
  if (!product) throw new ApiError(404, 'connector_not_found', `no such connector '${slug}'`);
  if (!registry.get(product.definition.id))
    throw new ApiError(409, 'connector_not_configured', 'connector_not_configured');
  const oauth = oauthOf(product.definition);
  // A device is connected on the device itself (`/v1/location/devices`).
  if (!oauth) throw new ApiError(422, 'connector_does_not_use_oauth');
  // A new account is not connected to a service the admin turned off.
  if (off.has(slug)) throw new ApiError(503, `integration_disabled:${slug}`, SERVICE_OFF_MESSAGE);
  const allowed = new Set(oauth.scopes?.([product.kind]) ?? []);
  if (extraScopes.some((scope) => !allowed.has(scope)))
    throw new ApiError(422, 'connector_scope_not_allowed', 'connector_scope_not_allowed');
  const begun = await connections.begin(userId, product.definition.id, {
    kind: product.kind,
    returnTo: redirectUri,
  });
  return { authorization_url: begun.url, state: begun.state, expires_in: begun.expiresIn };
}
