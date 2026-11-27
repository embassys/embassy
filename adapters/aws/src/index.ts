/**
 * Embassy as an AWS Lambda Web Function: one Node server that listens where
 * Lambda says (`AWS_LAMBDA_HTTP_ENDPOINT`, a host and port) and stores
 * everything in an Aurora Serverless express cluster, which it reaches
 * through Aurora's internet access gateway with IAM tokens signed by the
 * function's role. The CloudFormation template (`adapters/aws/template.yaml`)
 * sets `DATABASE_HOST` and `DATABASE_REGION`; the one setting a self-hoster
 * types is `EMBASSY_SECRET`.
 *
 * The server starts on the first request: it applies the migrations bundled
 * next to this file (`./drizzle`) under an advisory lock, then opens the
 * database. A failed start (a missing secret or database) shows on the page
 * and is retried on the next request.
 */
import { createServer } from 'node:http';
import { nodeHandler, startPostgresEmbassy } from '@embassys/runtime-node';
import { clusterFromEnv, clusterUrl, NO_CLUSTER, tokenPassword } from './database.ts';

// A paused cluster takes about 15 to 20 seconds to accept the first connection.
const CONNECT_SECONDS = 40;

function start() {
  const cluster = clusterFromEnv(process.env);
  return startPostgresEmbassy(process.env, {
    database: {
      urls: { pooled: cluster ? clusterUrl(cluster) : undefined },
      missing: NO_CLUSTER,
      ...(cluster ? { password: tokenPassword(cluster) } : {}),
      connectSeconds: CONNECT_SECONDS,
    },
  });
}

// The environment keeps running between requests, so work after a response
// only needs its errors logged, which the handler does by default.
const server = createServer(nodeHandler({ start }));

const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT || '127.0.0.1:3000';
const colon = endpoint.lastIndexOf(':');
const host = endpoint.slice(0, colon);
const port = endpoint.slice(colon + 1);
server.listen(Number(port), host, () => console.log(`Embassy is listening on ${host}:${port}.`));

// Lambda gives an environment about a second after SIGTERM: stop taking
// requests and exit.
process.once('SIGTERM', () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});
