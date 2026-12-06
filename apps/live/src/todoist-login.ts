/**
 * One-time set-up: signs the Todoist test account in to the test Todoist
 * app with the connector's own authorization and code exchange, and keeps
 * the refresh token in the configured token store (`token-store.ts`).
 * `todoist-check` and `pnpm live` then never need Todoist's consent page.
 *
 *   LIVE_TODOIST_CLIENT_ID=… LIVE_TODOIST_CLIENT_SECRET=… LIVE_TODOIST_TOKEN_FILE=… \
 *     pnpm --filter @embassys/live todoist-login
 *
 * The app must list http://localhost:8765/v1/connections/todoist/callback as
 * an OAuth redirect URL.
 */
import { createServer } from 'node:http';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { todoist, type TodoistSettings } from '@embassys/connector-todoist';
import { storeToken } from './todoist-token.ts';

const PORT = 8765;
const REDIRECT = `http://localhost:${PORT}/v1/connections/todoist/callback`;
const clientId = process.env.LIVE_TODOIST_CLIENT_ID;
const clientSecret = process.env.LIVE_TODOIST_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set LIVE_TODOIST_CLIENT_ID and LIVE_TODOIST_CLIENT_SECRET first.');
  process.exit(1);
}
const settings: TodoistSettings = { clientId, clientSecret };

const state = crypto.randomUUID();
const verifier = randomToken();
const authorize = todoist.auth.authorizeUrl({
  settings,
  redirectUri: REDIRECT,
  state,
  codeChallenge: await codeChallenge(verifier),
  kinds: ['task'],
});

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', REDIRECT);
  if (url.pathname !== new URL(REDIRECT).pathname) {
    response.writeHead(404).end();
    return;
  }
  const code = url.searchParams.get('code');
  if (url.searchParams.get('state') !== state || !code) {
    response
      .writeHead(400)
      .end(`Sign-in failed or was cancelled: ${url.searchParams.get('error') ?? 'no code'}.`);
    server.close();
    process.exitCode = 1;
    return;
  }
  try {
    const tokens = await todoist.auth.exchange(
      { settings, redirectUri: REDIRECT, code, codeVerifier: verifier },
      fetch,
    );
    const account = await todoist.auth.identify({ accessToken: tokens.accessToken }, fetch);
    response.writeHead(200, { 'content-type': 'text/plain' }).end('Done. Return to the terminal.');
    console.log(
      `Signed in as ${account.label}. Access token expires ${tokens.expiresAt?.toISOString() ?? 'never'}; granted ${tokens.scopes.join(',') || '(not said)'}.`,
    );
    if (!tokens.refreshToken) {
      console.error('Todoist returned no refresh token: is the app new enough to have them?');
      process.exitCode = 1;
    } else await storeToken(tokens.refreshToken);
  } catch (error) {
    response.writeHead(500, { 'content-type': 'text/plain' }).end('Failed; see the terminal.');
    console.error('The code exchange failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});

server.listen(PORT, () => {
  console.log('Open this URL and allow the Todoist test app:\n');
  console.log(authorize);
});
