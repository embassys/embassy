/**
 * The host as a Node program: `EMBASSY_SECRET` and `DATABASE_URL`, then
 * `node dist/server.mjs`. It listens on `PORT` (3000 by default).
 */
import { createServer } from 'node:http';
import { nodeHandler } from '@embassys/runtime-node';
import { start } from './host.ts';

const server = createServer(nodeHandler({ start: () => start(process.env) }));
const port = Number(process.env.PORT) || 3000;
server.listen(port, () => console.warn(`Listening on port ${port}.`));
process.once('SIGTERM', () => server.close(() => process.exit(0)));
