/**
 * Running Embassy on Node: what the Docker image, the AWS Lambda Web
 * Function, Vercel's and Netlify's functions and a deployment's own Node
 * program share. See docs/architecture.md, "Writing an adapter".
 */
export { clientIp } from './client-ip.ts';
export { nodeHandler, type NodeHandler, type NodeHandlerOptions } from './handler.ts';
export { callJobsUrl, JOBS_SETTINGS } from './jobs-url.ts';
export { bundledMigrations } from './migrations.ts';
export {
  startPostgresEmbassy,
  type NodeEmbassyOptions,
  type PostgresDatabase,
  type PostgresEmbassy,
  type PostgresEmbassyOptions,
} from './postgres.ts';
export { services, type ServiceCommand } from './services.ts';
export { SETUP_SETTINGS, setupDatabase, type SetupDatabaseOptions } from './setup-database.ts';
export { http2Fetch } from './http2.ts';
export { postWebhook, publicLookup } from './webhook.ts';
export {
  checkedLookup,
  publicFetch,
  publicFetchWith,
  type PublicFetchOptions,
  type Resolve,
} from './public-fetch.ts';
export { MAX_SLEEP_MS, MIN_SLEEP_MS, nextSleep, runWorker, type WorkerOptions } from './worker.ts';
