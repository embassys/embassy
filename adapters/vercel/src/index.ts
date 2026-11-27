/**
 * Embassy on Vercel: one Node function that serves every path, storing
 * everything in Postgres. The deploy button adds a Neon database, whose
 * integration sets `DATABASE_URL`; any other Postgres works through the same
 * variable. The one setting a self-hoster types is `EMBASSY_SECRET`;
 * everything else is set in the app and kept in the database.
 *
 * The server and its database client are built once per function instance
 * and reused across requests. Migrations run in the build, not here; see
 * `vite.config.ts` and the root `vercel.json`.
 */
import { nodeHandler, startPostgresEmbassy } from '@embassys/runtime-node';
import { copyUpdate } from '@embassys/server';
import { waitUntil } from '@vercel/functions';

// The copy the build was made from (vite.config.ts), for Update now (D179).
declare const __EMBASSY_COPY__: string | null | undefined;
const update = copyUpdate(typeof __EMBASSY_COPY__ === 'string' ? __EMBASSY_COPY__ : null);

/**
 * Seconds before an unused database connection is closed. The function keeps
 * running that long after a response, so connections close before Vercel
 * suspends the instance instead of going stale while it sleeps.
 */
const IDLE_SECONDS = 5;

const idle = () => new Promise((resolve) => setTimeout(resolve, (IDLE_SECONDS + 1) * 1000));

export default nodeHandler({
  start: () =>
    startPostgresEmbassy(process.env, {
      database: { migrate: false, idleSeconds: IDLE_SECONDS },
      // EMBASSY_UPDATE_URL, when set, names another page.
      ...(update && !process.env.EMBASSY_UPDATE_URL ? { update } : {}),
    }),
  // Vercel sets it from the connection and drops any value the client sent.
  clientIp: (request) => request.headers.get('x-real-ip'),
  waitUntil: (promise) => waitUntil(Promise.all([promise, idle()])),
});
