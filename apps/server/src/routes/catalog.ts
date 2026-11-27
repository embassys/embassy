/**
 * The client API's catalog routes: `GET /v1/catalog` (public), `GET /v1/connectors`,
 * `GET /v1/connectors/{slug}` and `GET /v1/templates/{ref}`; see `../catalog.ts`.
 */
import { apiError } from '../api.ts';
import {
  detailQuery,
  offered,
  servedCatalog,
  servedId,
  servedTemplate,
  withTemplates,
} from '../catalog.ts';
import { parseQuery } from '../errors.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';

export const catalogRoutes: RouteModule = (app, { registry, contract, mayConnect }) => {
  // Presentation only, so public: an app draws it before anyone signs in.
  app.get('/v1/catalog', (c) => {
    // Envoy's, with what this server's connectors add (D154).
    const { body, etag } = servedCatalog(contract);
    const headers = { etag, 'cache-control': 'no-cache' };
    const sent = c.req.header('if-none-match') ?? '';
    const tags = sent.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (sent === '*' || tags.includes(etag)) return c.body(null, 304, headers);
    return c.json(body, 200, headers);
  });

  app.get('/v1/connectors', async (c) => {
    const all = await offered(registry, contract);
    return c.json(await Promise.all(all.map((one) => withTemplates(one, { limit: 25 }))));
  });

  app.get('/v1/connectors/:slug', async (c) => {
    const query = parseQuery(c, detailQuery);
    const one = (await offered(registry, contract)).find(
      (o) => o.connector.slug === c.req.param('slug'),
    );
    if (!one) return apiError(c, 404, 'connector_not_found', 'connector_not_found');
    return c.json(await withTemplates(one, query));
  });

  // Any contract in the catalog, offered here or not: a permission that
  // pinned one is still described by it. A plugin's capability that Envoy's
  // catalog has not got has one made from its own declaration; a custom
  // connector's, only for the people who may use it (D208).
  app.get('/v1/templates/:ref', async (c) => {
    const ref = c.req.param('ref');
    const custom = contract.unlistedTemplate(ref);
    const template =
      custom && !mayConnect(userOf(c).userId, custom.connectorId)
        ? undefined
        : servedTemplate(ref, registry, contract);
    if (!template) return apiError(c, 404, 'template_not_found', 'template_not_found');
    return c.json(await servedId(template));
  });
};
