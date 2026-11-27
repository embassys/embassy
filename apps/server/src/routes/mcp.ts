/**
 * The MCP endpoint (`/mcp`), behind access tokens this server issued. Its
 * CORS and the limiter at the edge run in the server's outer app, before this.
 */
import { assistantMaker } from '../assistant-maker.ts';
import { credentialOf } from '../credentials.ts';
import type { RouteModule } from '../services.ts';

export const mcpRoutes: RouteModule = (app, { mcp, mcpAuth, auth }) => {
  const handler = mcp.handler();
  /**
   * The company that makes an assistant, as its request page names it (D142,
   * D251): a metadata document's address names it alone, so only a
   * registered client's addresses are looked up.
   */
  const makerOf = async (clientId: string) =>
    assistantMaker(
      clientId,
      clientId.startsWith('https://')
        ? null
        : await auth.accounts.clientRedirects(clientId).catch(() => null),
      null,
    ).name;
  app.all('/mcp', (c) =>
    mcpAuth.protect(async (request, principal) => {
      c.set('principal', {
        kind: 'assistant',
        userId: principal.userId,
        role: null,
        clientId: principal.clientId,
      });
      return handler(request, {
        userId: principal.userId,
        clientId: principal.clientId,
        agentKey: principal.agentKey,
        disconnected: principal.disconnected
          ? { credentialId: await credentialOf(auth, principal.userId, principal.clientId) }
          : undefined,
        maker: await makerOf(principal.clientId),
      });
    })(c.req.raw),
  );
};
