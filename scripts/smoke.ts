/**
 * Runs the smoke flow (see `apps/server/testing/smoke.ts`) against a running tenant:
 *
 *   node scripts/smoke.ts http://localhost:5173 you@example.com your-password
 *
 * With EMBASSY_SECRET set to the server's deploy secret, a server that is not
 * set up yet is set up first, with that account as its admin.
 */
import { smoke } from '../apps/server/testing/smoke.ts';

const [base = 'http://localhost:5173', email = 'owner@example.com', password = 'owner-password'] =
  process.argv.slice(2);
const secret = process.env.EMBASSY_SECRET;

await smoke({
  base,
  signIn: { email, password },
  setup: secret ? { secret } : undefined,
  log: (step, detail) => console.log(`✓ ${step}${detail ? `: ${detail}` : ''}`),
});
