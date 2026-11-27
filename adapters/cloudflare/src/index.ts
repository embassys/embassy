/**
 * Embassy on Cloudflare Workers, storing everything in D1.
 *
 * The server is built once per isolate and reused across requests: D1 is a
 * binding rather than a connection, so nothing has to be opened or closed per
 * request. Its one setting is the `EMBASSY_SECRET` Worker secret; everything
 * else is set in the app and kept in D1. `serveEmbassy` answers `/health`
 * without waiting for the start, shows a failed start and retries it on the
 * next request, and keeps the Worker running after each response until the
 * server's work beside it is done.
 */
import { platformFetchClientMetadata } from '@embassys/auth';
import {
  copyUpdate,
  createEmbassy,
  embassyOptionsFromEnv,
  serveEmbassy,
  type EmbassyHandler,
} from '@embassys/server';
import { createDatabase, d1Storage } from '@embassys/storage-d1';

export interface Env {
  DB: D1Database;
  [name: string]: unknown;
}

// The copy the build was made from (vite.config.ts), for Update now (D179).
declare const __EMBASSY_COPY__: string | null | undefined;
const update = copyUpdate(typeof __EMBASSY_COPY__ === 'string' ? __EMBASSY_COPY__ : null);

// The env object is stable for an isolate's lifetime.
let cached: { env: Env; serve: EmbassyHandler } | null = null;

function serverFor(env: Env): EmbassyHandler {
  if (cached?.env !== env) {
    const serve = serveEmbassy(() =>
      createEmbassy({
        // EMBASSY_UPDATE_URL, when set, names another page.
        ...(update ? { update } : {}),
        ...embassyOptionsFromEnv(env),
        storage: d1Storage(createDatabase(env.DB)),
        // Workers cannot reach private addresses, which CIMD requires us to refuse.
        platform: { fetchClientMetadata: platformFetchClientMetadata() },
      }),
    );
    cached = { env, serve };
  }
  return cached.serve;
}

export default {
  fetch(request, env, ctx) {
    return serverFor(env)(request, {
      clientIp: request.headers.get('cf-connecting-ip'),
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
  // The Cron Trigger in the root wrangler.jsonc: the scheduled job (D30).
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      serverFor(env)
        .embassy()
        .then((embassy) => embassy.runJobs()),
    );
  },
} satisfies ExportedHandler<Env>;
