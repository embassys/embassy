/**
 * Embassy as a Node server, the program in the Docker image: one process that
 * serves every path on `PORT` (3000 by default), storing everything in the
 * Postgres that `DATABASE_URL` names. The one setting a self-hoster types is
 * `EMBASSY_SECRET`; everything else is set in the app and kept in the database.
 *
 * The server starts on the first request: it applies the migrations bundled
 * next to this file (`./drizzle`), then opens the database. A failed start
 * (a missing secret or database) shows on the page and is retried on the next
 * request. A connection string may name the database's certificate
 * authorities with `sslrootcert`.
 */
import { createServer } from 'node:http';
import { nodeHandler, startPostgresEmbassy } from '@embassys/runtime-node';
import { renderUpdate } from './update.ts';

const update = renderUpdate(process.env);
const server = createServer(
  nodeHandler({ start: () => startPostgresEmbassy(process.env, update ? { update } : {}) }),
);

const port = Number(process.env.PORT) || 3000;
server.listen(port, () => console.log(`Embassy is listening on port ${port}.`));

// The scheduled job (D30), every hour, through the same route other hosts'
// schedulers call. The timer does not keep the process alive.
const JOB_INTERVAL_MS = 60 * 60 * 1000;
// With EMBASSY_JOBS_TOKEN, the route runs only for whoever sends it, this timer too.
const jobsToken = process.env.EMBASSY_JOBS_TOKEN?.trim();
setInterval(() => {
  fetch(`http://127.0.0.1:${port}/jobs/run`, {
    method: 'POST',
    ...(jobsToken ? { headers: { authorization: `Bearer ${jobsToken}` } } : {}),
  })
    .then((response) => response.body?.cancel())
    .catch((error) => console.error('jobs', error));
}, JOB_INTERVAL_MS).unref();

// Platforms stop a container with SIGTERM: finish the requests in flight, then exit.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
