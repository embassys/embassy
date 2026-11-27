/**
 * `@embassys/server/catalog`: the client API's catalog as the server offers
 * it, for code outside a server that speaks the client API's names, such as
 * an importer of another server's data (docs/client-api.md). Typed here rather than
 * re-exported, so the published declarations need no type for the catalog's
 * JSON.
 */
import type { TemplateOut } from '@embassys/contracts';
import * as catalog from '../catalog.ts';

/** The URL whose paths name catalog entries' IDs, for compatibility with the apps (docs/compatibility.md). */
export const CATALOG_ID_NAMESPACE: string = catalog.CATALOG_ID_NAMESPACE;

/** A connector's catalog ID, by its slug, made the same way for one outside the catalog too. */
export const catalogId: (slug: string) => Promise<string> = catalog.catalogId;

/** The client API's template for a ref, such as `calendar.read@1`, as `GET /v1/templates/{ref}` answers it. */
export function envoyTemplate(ref: string): TemplateOut | undefined {
  // The JSON is the client API's `TemplateOut`; its inferred type only differs in
  // marking keys other templates have as optional `undefined`.
  return catalog.envoyTemplate(ref) as TemplateOut | undefined;
}
