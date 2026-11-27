/**
 * One-time set-up: signs a Google test account in to the test OAuth client
 * and prints the refresh token to store in your password manager. Run it once
 * for each test account; the live run then never needs Google's consent screen.
 *
 *   LIVE_GOOGLE_CLIENT_ID=… LIVE_GOOGLE_CLIENT_SECRET=… pnpm --filter @embassys/live google-login
 *
 * The OAuth client must list http://localhost:8765/callback as a redirect URI.
 * The token is printed, never written to disk.
 */
import { createServer } from 'node:http';
import { TEST_SCOPES, TOKEN_URL } from './google.ts';

const PORT = 8765;
const REDIRECT = `http://localhost:${PORT}/callback`;
const clientId = process.env.LIVE_GOOGLE_CLIENT_ID;
const clientSecret = process.env.LIVE_GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set LIVE_GOOGLE_CLIENT_ID and LIVE_GOOGLE_CLIENT_SECRET first.');
  process.exit(1);
}

const state = crypto.randomUUID();
const authorize = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authorize.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  // Sign-in identity and every scope the server asks for (calendar, mail, documents),
  // which also lets the runner seed events and read the sign-in codes sent to the address.
  scope: ['openid', 'email', ...TEST_SCOPES].join(' '),
  access_type: 'offline',
  prompt: 'consent',
  state,
}).toString();

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', REDIRECT);
  if (url.pathname !== '/callback') {
    response.writeHead(404).end();
    return;
  }
  const code = url.searchParams.get('code');
  if (url.searchParams.get('state') !== state || !code) {
    response.writeHead(400).end('Sign-in failed or was cancelled. Run the command again.');
    server.close();
    process.exitCode = 1;
    return;
  }
  const tokens = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const body = (await tokens.json()) as { refresh_token?: string; error?: string };
  response
    .writeHead(200, { 'content-type': 'text/plain' })
    .end(
      body.refresh_token ? 'Done. Return to the terminal.' : 'No refresh token; see the terminal.',
    );
  server.close();
  if (!body.refresh_token) {
    console.error('Google returned no refresh token:', body.error ?? 'unknown error');
    process.exitCode = 1;
    return;
  }
  console.log(
    '\nStore this in your password manager as LIVE_GOOGLE_REFRESH_TOKEN for the first test ' +
      'account, or LIVE_GOOGLE_REFRESH_TOKEN_2 for the second:\n',
  );
  console.log(body.refresh_token);
});

server.listen(PORT, () => {
  console.log('Open this URL and sign in with the Google test account:\n');
  console.log(authorize.href);
});
