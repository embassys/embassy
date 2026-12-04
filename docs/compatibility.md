# Compatibility with Envoy's apps and Embassys central

Status: current. Last reviewed: 2026-12-04.

Embassy is a self-hosted server, but it is not alone: Envoy's phone and web apps can sign in to it, and Embassys central gives it a directory entry, a push relay and email. Both were built for Envoy, Embassys' hosted service, before Embassy existed, so Embassy speaks their protocols as they are, and some names in its code and on the wire say "envoy" or "embassys". This page lists every such identifier, why it stays and how a deployment names its own where it can (`createEmbassy`'s `clients` option, D112). A server that names nothing uses today's values, so Embassys' apps and central keep working with it; what Envoy's apps already send is accepted whatever a deployment names. The brand people see is not one of these: it is the deployment's, else the server's name ([Web app and design](web-app.md#the-brand), D113).

## Behavior

### Envoy's client API

- **`/v1`.** Embassy serves Envoy's client API unchanged: its paths, snake_case fields, status codes, error envelope (`{error, reason, message, trace_id}`) and paging headers (D28, [Client API](client-api.md)). Envoy's iPhone, iPad, Mac and Android apps and its web app call it, so they work against any Embassy server. `contracts/` holds Envoy's OpenAPI document and examples, copied unchanged, and a test checks each response against them.
- **Tools on one's own accounts (D263, before it D187).** Envoy's apps set an assistant on each permission (`PUT /v1/grants/{grant_id}/assistants/{credential_id}`, `AssistantStateIn`). On someone else's permission that answers 410 `agent_settings_removed` now: what others share has no agent settings; on one's own permission it answers 422 `own_agent_access_per_resource`, with the route to use in `details.data_access`, since one's own data is set per tool on each account. `GrantOut.assistants`, the access list's and `GET /v1/credentials/{credential_id}/limits` show what the settings come to on each permission, so an app that only knows them still shows the truth. An assistant blocked on every account it would use of its own person's data is refused with Envoy's `own_agent_blocked`, naming the tool. `/v1/me` leaves out D150's `require_own_agent_approval`, so the apps hide that switch, and one sent is ignored. The settings themselves are Embassy's `GET /v1/credentials/{credential_id}/data-access` and its two `PUT`s ([Client API](client-api.md#served)), which Envoy's native apps can call when they support it; its path avoids `/v1/credentials/{id}/access`, which Envoy served until 2026-10-13.
- **`X-Envoy-Mobile-Session`.** The phone apps send their session token in this header on every call ([Auth and MCP](auth-and-mcp.md)). It is always accepted; `clients.sessionHeader` names another a deployment's own apps send, read first (`phoneSession` in `apps/server/src/clients.ts`).
- **`X-Envoy-Install`.** A phone app names its install in this header when it connects itself as a location or calendar device and when it lists or answers that device's asks, and `/v1/connections` marks that install's accounts `this_device` (`installId` in `apps/server/src/connections-api.ts`, [Sensitive answers from a device](sensitive-data.md)). The value is a UUID; the name cannot be configured.
- **The phone apps.** `clients.mobileApps` lists them, each `{ platform, bundleId, callbackScheme, storeUrl? }` (`storeUrl`, an https store page, is what a request emailed to a guest links to, D129); left out, Embassys' (`EMBASSYS_APPS`): iOS `ai.embassys.app` with callbacks at `com.embassys.ios://auth` and `com.embassys.ios://connection`, Android `ai.embassys.app` at `ai.embassys.envoy://…`. Apps start signing in at `/auth/mobile/start` naming a platform, never a URL, and the server hands the result back to that platform's app; a platform with no app answers `422 unsupported_platform`. Embassy's own `/auth/mobile/apple/start` and `/auth/mobile/apple` let an app sign in with its own Sign in with Apple button where the deployment names its bundle ID (D250); Envoy has no such calls, and its apps keep the browser sign-in. Push registration (`POST /v1/push-devices`) takes only these bundle IDs, iOS's for APNs and Android's for FCM, else `422 unknown_app` ([Push notifications](push-notifications.md)).
- **The web apps.** `clients.webApps` lists the origins of other servers' web apps that may sign in here and call this server's API from their pages (D152); left out, Embassys' (`EMBASSYS_WEB_APPS`): `https://app.embassys.ai` and `https://staging.embassys.ai`. `[]` turns it off. Each is an http(s) origin, else the server does not start.
- **`envoy_location` and `envoy_calendar`.** The phone's location and calendar connectors keep the slugs the apps know them by (`packages/connector-device/src/index.ts`), shown in `/v1/connections`.
- **`envoy_link_` tokens.** Share links use Envoy's token scheme, `envoy_link_` followed by 32 random bytes in base64url (`LINK_TOKEN_SCHEME` in `packages/core/src/share-links.ts`, [Permissions](permissions.md#share-links-and-saved-links)), the same tokens Envoy makes. `clients.linkTokenPrefix` names another prefix for new links (lowercase words joined by `_`, `ShareLinks`' `tokenPrefix`); tokens with `envoy_link_` are accepted either way.
- **IDs in the `https://envoy.embassys.ai/…` namespace.** Catalog connectors and templates have Envoy's IDs: `uuid5(NAMESPACE_URL, "https://envoy.embassys.ai/connectors/<slug>")` and `…/templates/<ref>`, as Envoy's Python code makes them (`CATALOG_ID_NAMESPACE` and `catalogId` in `apps/server/src/catalog.ts`). Envoy's apps keep connectors and templates by these IDs, so the namespace cannot be configured. The URL is only a namespace for the hash; nothing is fetched from it. A connector Envoy does not have gets an ID the same way.
- **Envoy's skill.** `/mcp` serves Envoy's `embassys-access` skill, byte for byte for Envoy's tools, so an assistant learns the same rules on either service; its text is written from the connectors' hints (D101, [Auth and MCP](auth-and-mcp.md)).

### The MCP server's identifiers

Envoy's card, hosts that keep results and assistants read these exact strings, so `packages/mcp/src/protocol-ids.ts` keeps them in one place, with a note that they change only together with them:

- `ai.embassys/records`, the `_meta` key a write's records reach the card under, and `ai.embassys/events`, the MCP events extension, advertised beside the final extension's `io.modelcontextprotocol/events` (D266, [MCP events](mcp-events.md)).
- `embassys.account` and `embassys.open`, the keys of the two questions a call asks in the client.
- `skill://embassys/embassys-access/SKILL.md`, the skill's URI, and the card's `ui://embassys/request-<hash>.html` and `embassys://app/version`, which `@embassys/card` defines. Every earlier card address keeps answering (with the current card, D140), because hosts keep the address from the tool list they cached.
- `embassy`, the server's name in `initialize`.

### Embassys central

- **`https://central.embassys.ai`.** Central is `clients.central`, `{ url, name }`; left out, Embassys central at `CENTRAL_URL` (`apps/server/src/config.ts`, `https://central.embassys.ai` unless development changes it) named `Embassys`, the name the admin's messages and the privacy page give it. `null` leaves the server without a central: it cannot join a federation (`POST /v1/admin/federation` answers 400, a headless server with `EMBASSY_CENTRAL_*` does not start), has no push relay and sends email only through a provider of its own. A server talks to central only once its admin registers it (D49), and sends email through central only when no provider of its own is set up ([Email](email.md)).
- **`embassys-tenant/1`.** Servers and central sign their calls with Envoy's federation protocol and publish the handshake at `/.well-known/embassys-tenant` (its `auth` names Envoy's `/auth/mobile/start` and `/auth/login`, both served, D52); central's own keys are at `/.well-known/embassys-central` ([Central protocol](central-protocol.md)). Test vectors made from Envoy's Python implementation check the bytes.
- **Directory and email.** Registering and central's email API are central's own APIs, called as Envoy's tenants call them, with the owner's `emb_live_…` key from central's portal ([Central protocol](central-protocol.md)). Push no longer goes through central: the server sends to Apple and Google itself, with the same payloads Envoy's apps open ([Push notifications](push-notifications.md), D143).

### Names that stay "tenant"

Envoy's federation calls a server a tenant, and so do central's API and Envoy's push body. Embassy's code and docs call it the server (`createEmbassy`, `Embassy`, D121), but these names are read by other parties and stay as they are:

- `embassys-tenant/1`, the federation protocol's ID (`createFederation('embassys-tenant/1', …)`, `embassysTenantV1` in `@embassys/central`), and its handshake at `/.well-known/embassys-tenant`.
- Central's API: `/v1/tenants` (registering and reading a server), the `tenant` field of its entries and of every signed call (`Signed.tenant`, the peer's `tenant` in `/federation/v1/*`), `TenantStatus` (`pending`, `active`, `suspended`) and the `tenant_*` reasons (`tenant_not_found`, `tenant_unreachable`, `tenant_unavailable`, `tenant_closed`, `tenant_suspended`, `same_tenant`). `Tenant` in `@embassys/central` is the handshake's and the directory's entry, as the protocol names it.
- `tenant` in the sealed push body the phone apps read (Envoy's, [Push notifications](push-notifications.md)), and the `tenant` column of `used_nonces`, the replay guard's key, on both backends (the schema does not change for a name).

### What Envoy's server names

Envoy's hosted service runs Embassy with Embassys' values (`createEmbassy`'s options, through `startPostgresEmbassy`). Those that are not the defaults any more it passes itself:

| Option           | Value Envoy passes                                           | Default for any other server               |
| ---------------- | ------------------------------------------------------------ | ------------------------------------------ |
| `brand.name`     | `Embassys`                                                   | the server's name (`Embassy` before setup) |
| `brand.wordmark` | `EMBASSYS_WORDMARK` from `@embassys/design`                  | none: the name in the brand type           |
| `brand.favicon`  | `EMBASSYS_FAVICON` from `@embassys/design`, Embassys' b      | `FAVICON`, a neutral doorway mark          |
| `clients.*`      | nothing: the defaults are Embassys' apps, header and central | as Envoy's                                 |

## Known limits and open questions

- Central's API for phone approvals is a draft and may change ([Permissions](permissions.md#phone-approvals-through-central)).
- A server that never registers with central works on its own, but its people cannot ask people on other servers, and its phone apps get no push notifications.

## Sources

- `apps/server/src/routes/data-access.ts`, `apps/server/src/routes/grants.ts` (the older per-permission route)
- `apps/server/src/clients.ts`, `apps/server/src/connections-api.ts`, `packages/connector-device/src/index.ts`, `apps/server/src/mobile-auth.ts`, `apps/server/src/routes/mobile.ts`, `apps/server/src/routes/push-devices.ts`, `apps/server/src/catalog.ts`, `apps/server/src/config.ts`, `apps/server/tests/brand-and-clients.test.ts`, `apps/server/tests/web-apps.test.ts`, `apps/server/tests/catalog.test.ts`, `apps/server/tests/contract.test.ts`
- `packages/core/src/share-links.ts`, `packages/core/tests/share-links.test.ts`
- `packages/mcp/src/protocol-ids.ts`, `packages/mcp/src/skills.ts`, `packages/mcp/tests/skills.test.ts`
- `packages/central/src`, `packages/central/tests/vectors.json`, `apps/server/src/notifications.ts` (the push body's `tenant`), `packages/storage-sql/src/storage.ts` (`used_nonces`)
- `packages/design/src/index.ts` (`FAVICON`, `EMBASSYS_FAVICON`), `packages/design/art/`
- `contracts/`

## Related pages

- [Product](product.md)
- [Client API](client-api.md)
- [Central protocol](central-protocol.md)
- [Auth and MCP](auth-and-mcp.md)
- [Decisions](decisions.md) (D112, D121)
