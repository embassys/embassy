/**
 * What assistants and other servers read before they call: OAuth discovery
 * (RFC 8414 / OIDC) for the issuer `${publicUrl}/api/auth`, at both the
 * path-inserted location MCP clients try first and the issuer-relative one;
 * RFC 9728 protected resource metadata for `/mcp`; and the federation
 * handshake. Public, and read by browser-based clients too.
 */
import { AUTH_BASE_PATH, mcpResource } from '@embassys/auth';
import { HANDSHAKE_PATH, handshakeDocument } from '@embassys/central';
import { onServer } from '@embassys/core';
import { cors } from 'hono/cors';
import type { RouteModule } from '../services.ts';
import { SOFTWARE_VERSION } from '../version.ts';

export const discoveryRoutes: RouteModule = (
  app,
  { auth, federation, publicUrl, links, value },
) => {
  app.use('/.well-known/*', cors({ origin: '*', allowMethods: ['GET', 'HEAD', 'OPTIONS'] }));
  const serverMetadata = (request: Request) => auth.serverMetadata(request);
  const openIdMetadata = (request: Request) => auth.openIdMetadata(request);
  app.get(`/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`, (c) =>
    serverMetadata(c.req.raw),
  );
  app.get('/.well-known/oauth-authorization-server', (c) => serverMetadata(c.req.raw));
  app.get(`/.well-known/openid-configuration${AUTH_BASE_PATH}`, (c) => openIdMetadata(c.req.raw));
  app.get(`${AUTH_BASE_PATH}/.well-known/openid-configuration`, (c) => openIdMetadata(c.req.raw));
  // RFC 9728 protected resource metadata for /mcp, served by the MCP plugin.
  app.on(
    ['GET', 'HEAD'],
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*'],
    (c) => auth.handler(c.req.raw),
  );

  // A server that hasn't joined a federation still says what it is, with no
  // name and no keys, so the apps can add it by its address (D151).
  const unnamed = handshakeDocument({
    name: '',
    displayName: value.serverName,
    publicUrl,
    keys: {},
    acceptsExternal: false,
    features: [],
    softwareVersion: SOFTWARE_VERSION,
    mcpUrl: mcpResource(publicUrl),
    auth: {
      mobileStart: onServer(links.mobileStart(), publicUrl),
      webLogin: onServer(links.webLogin(), publicUrl),
    },
  });
  app.get(HANDSHAKE_PATH, async (c) =>
    c.json(federation ? await federation.handshake() : unnamed, 200, {
      'cache-control': 'public, max-age=300',
    }),
  );
};
