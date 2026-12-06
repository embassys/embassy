/**
 * One-time set-up: signs a Microsoft test account (M365 / Entra test tenant
 * via `LIVE_MICROSOFT_TENANT`, or personal Outlook.com) in to the test Entra
 * app and prints the refresh token to store in your password manager.
 *
 *   op run --env-file .env.live.1password -- pnpm --filter @embassys/live microsoft-login
 *
 * The app must list http://localhost:8765/callback as a Web redirect URI.
 * The token is printed, never written to disk.
 */
import { createServer } from 'node:http';
import { codeChallenge, randomToken } from '@embassys/connector-sdk';
import { SCOPES } from '@embassys/connector-microsoft';
import { microsoftLoginBase } from './microsoft.ts';

const PORT = 8765;
const REDIRECT = `http://localhost:${PORT}/callback`;
const tenant = process.env.LIVE_MICROSOFT_TENANT?.trim() || undefined;
const LOGIN = microsoftLoginBase(tenant);
const clientId = process.env.LIVE_MICROSOFT_CLIENT_ID;
const clientSecret = process.env.LIVE_MICROSOFT_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set LIVE_MICROSOFT_CLIENT_ID and LIVE_MICROSOFT_CLIENT_SECRET first.');
  process.exit(1);
}

const state = crypto.randomUUID();
const verifier = randomToken();
const authorize = new URL(`${LOGIN}/authorize`);
authorize.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  // Every permission the server asks for: calendar and mail.
  scope: SCOPES.join(' '),
  prompt: 'select_account',
  state,
  code_challenge: await codeChallenge(verifier),
  code_challenge_method: 'S256',
}).toString();

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', REDIRECT);
  if (url.pathname !== '/callback') {
    response.writeHead(404).end();
    return;
  }
  const code = url.searchParams.get('code');
  if (url.searchParams.get('state') !== state || !code) {
    response
      .writeHead(400)
      .end(
        `Sign-in failed or was cancelled: ${url.searchParams.get('error_description') ?? 'no code'}. Run the command again.`,
      );
    server.close();
    process.exitCode = 1;
    return;
  }
  const tokens = await fetch(`${LOGIN}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const body = (await tokens.json()) as {
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  response
    .writeHead(200, { 'content-type': 'text/plain' })
    .end(
      body.refresh_token ? 'Done. Return to the terminal.' : 'No refresh token; see the terminal.',
    );
  server.close();
  if (!body.refresh_token) {
    console.error('Microsoft returned no refresh token:', body.error_description ?? body.error);
    process.exitCode = 1;
    return;
  }
  console.log(
    '\nStore this in your password manager and reference it as LIVE_MICROSOFT_REFRESH_TOKEN:\n',
  );
  console.log(body.refresh_token);
});

server.listen(PORT, () => {
  console.log(
    `Open this URL and sign in with the Microsoft test account (tenant: ${tenant ?? 'common'}):\n`,
  );
  console.log(authorize.href);
});
