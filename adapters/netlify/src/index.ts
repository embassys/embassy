/**
 * Embassy on Netlify: one function that serves every path, storing everything
 * in Netlify Database, the Postgres Netlify creates for the site on its first
 * deploy (`@netlify/database` in the root `package.json` is what asks for it)
 * and names in `NETLIFY_DB_URL`. Any other Postgres works through
 * `DATABASE_URL`. The one setting a self-hoster types is `EMBASSY_SECRET`;
 * everything else is set in the app and kept in the database.
 *
 * The server and its database client are built once per function instance
 * and reused across requests. Netlify applies the migrations before a deploy
 * goes live; see the root `netlify.toml`.
 */
import { startPostgresEmbassy } from '@embassys/runtime-node';
import { copyUpdate } from '@embassys/server';
import { netlifyHandler } from './handler.ts';

// The copy the build was made from (vite.config.ts), for Update now (D179).
declare const __EMBASSY_COPY__: string | null | undefined;
const update = copyUpdate(typeof __EMBASSY_COPY__ === 'string' ? __EMBASSY_COPY__ : null);

/**
 * Seconds before an unused database connection is closed. The function keeps
 * running that long after a response, so connections close before the
 * instance is frozen instead of going stale while it sleeps.
 */
const IDLE_SECONDS = 5;

export default netlifyHandler({
  start: () =>
    startPostgresEmbassy(process.env, {
      database: { migrate: false, idleSeconds: IDLE_SECONDS },
      // EMBASSY_UPDATE_URL, when set, names another page.
      ...(update && !process.env.EMBASSY_UPDATE_URL ? { update } : {}),
    }),
  lingerMs: (IDLE_SECONDS + 1) * 1000,
});
