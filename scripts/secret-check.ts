/**
 * Fails a host's build when `EMBASSY_SECRET` would not start the server, so a
 * deploy button's form value that is too short or typed by hand stops the
 * deploy instead of the server's first request (D178). The Vercel and Netlify
 * builds run it first, from their adapter's folder:
 *
 *   node ../../scripts/secret-check.ts
 *
 * It applies the server's own rule (`secretProblem`) and never prints the value.
 */
import { secretProblem } from '../packages/core/src/keyring.ts';

const PAGE = 'https://embassys.github.io/embassy/deploy-secret.html';

const where = process.env.VERCEL
  ? "In the project's Settings, Environment Variables, set EMBASSY_SECRET to it, then Redeploy from the Deployments tab."
  : process.env.NETLIFY
    ? "In the site's Project configuration, Environment variables, set EMBASSY_SECRET to it, then Trigger deploy from the Deploys tab."
    : 'Set EMBASSY_SECRET to it and build again.';

// EMBASSY_SECRET_PREVIOUS is left alone, as the server leaves it: an old
// secret may predate the rule.
const problem = secretProblem(process.env.EMBASSY_SECRET);
if (problem) {
  console.error(`EMBASSY_SECRET ${problem}.`);
  console.error(`Make one at ${PAGE} and keep it in your password manager. ${where}`);
  process.exit(1);
}
console.log('EMBASSY_SECRET is a random value of 32 or more characters.');
