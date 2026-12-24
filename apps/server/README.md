# Embassy

Run an MCP server that connects AI assistants to Gmail, Google Calendar, Google Docs, Outlook and Todoist. Each person connects their own accounts, controls access and can review an activity log. Embassy stores encrypted provider tokens in your database.

One package includes the server, web app, connectors and database migrations. Choose **Node.js with PostgreSQL** or **Cloudflare Workers with D1**.

## Node.js with PostgreSQL

Start in an empty directory with Node.js 24 and a dedicated PostgreSQL database. The database user needs permission to create tables and apply migrations.

```sh
npm init -y
npm install --save-exact @embassys/server
```

Save this as `server.mjs`.

```js
import { createServer } from 'node:http';
import { nodeHandler, startPostgresEmbassy } from '@embassys/server/node';

const handler = nodeHandler({ start: () => startPostgresEmbassy(process.env) });
createServer(handler).listen(3000, '127.0.0.1');
```

Set `DATABASE_URL` to your PostgreSQL connection string. Set `EMBASSY_SECRET` to a random, persistent value of at least 32 characters. Generate one with `openssl rand -hex 32` and store it in a password manager. Keep it out of source control and back it up separately from the database. You need the same secret after a restart to decrypt stored data.

Run `node server.mjs` and open [local setup](http://127.0.0.1:3000/app/setup). The first request applies the bundled migrations. Enter your secret and create the administrator account.

For a public deployment, use HTTPS. The [Docker template](https://github.com/embassys/embassy/tree/main/templates/docker) also shows how to schedule background jobs and shut down gracefully.

## Cloudflare Workers with D1

[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/embassys/embassy/tree/main/templates/cloudflare) to create a Worker and D1 database. This requires Workers Paid. Save the `EMBASSY_SECRET` you supply during deployment. Open `/app/setup` on the deployed Worker and enter the same secret.

The [standalone Worker template](https://github.com/embassys/embassy/tree/main/templates/cloudflare) uses this entry point.

```js
export { default } from '@embassys/server/cloudflare';
```

To try it locally, copy the template directory, run `npm ci`, copy `.dev.vars.example` to `.dev.vars` and set a development-only `EMBASSY_SECRET`. Then run the following commands from the template directory.

```sh
npx wrangler d1 migrations apply DB --local
npm run dev
```

Open `/app/setup` at the local URL Wrangler prints. For an existing Worker, keep the `DB` binding, `nodejs_compat` flag and cron trigger from the template. Set the D1 `migrations_dir` to `node_modules/@embassys/server/migrations/d1`. The template's `npm run deploy` applies remote migrations before uploading the Worker.

## Connect an assistant

After setup, connect an account in the web app. Point an MCP client at `/mcp` on your server's HTTPS origin and approve the permissions it needs.

See the [deployment guides](https://github.com/embassys/embassy#readme), [package entry points](https://github.com/embassys/embassy/blob/main/docs/tooling.md#packages-outside-the-workspace) and [release notes](https://github.com/embassys/embassy/releases).
