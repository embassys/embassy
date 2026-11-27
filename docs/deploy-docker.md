# Deploy with Docker

Status: current guide. Last reviewed: 2026-10-31.

Runs the server as one Node server in a container, on Postgres. The root `Dockerfile` builds it, and every container host uses the same image: Render through the Deploy to Render button, a server of your own through Docker Compose, Railway with the steps below, and Google Cloud Run through its own Cloud Shell script ([Deploy on Google Cloud Run](deploy-cloud-run.md)). The one setting is the deploy secret, `EMBASSY_SECRET`, plus the database address, which the host or the Compose file supplies. Everything else is set in the app. This guide has been exercised locally with Docker Compose and through the Render button; Railway is untried. See [Verification history](#verification-history). See Known limits.

## Deploy with the Render button

The README's button opens Render's Blueprint flow for this repository, which reads the root `render.yaml`. Render then:

1. asks the self-hoster to sign in to Render (with GitHub or email) and to name the Blueprint;
2. creates a web service built from the root `Dockerfile` (free plan) and a Postgres database (the smallest paid plan, `basic-256mb`, since Render deletes free databases after 30 days), and gives the service the database's address as `DATABASE_URL`;
3. generates `EMBASSY_SECRET` (`generateValue` in `render.yaml`: a random base64 256-bit value, made only when the variable does not exist yet), so the form asks for nothing; see [the deploy secret](#the-deploy-secret) below;
4. builds the image and starts it.

Copy the deploy secret from the service's Environment tab (`EMBASSY_SECRET`) into your password manager, then open the service's `onrender.com` address: it sends you to `/app/setup`, where you paste the deploy secret, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as on [Cloudflare](deploy-cloudflare.md#steps), steps 6 and 7. The plans can be changed in the Render dashboard afterwards. A free web service sleeps after a while without visits, and the first request after that waits for it to start.

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. Render has no spending limit: its instances cost a fixed price and bandwidth over the plan's is billed, so watch the projected charges on its billing page. On Railway, set a hard limit under [cost control](https://docs.railway.com/pricing/cost-control).

### The deploy secret

`EMBASSY_SECRET` is the server's master key and its setup code: a random value of at least 32 characters. On Render it is generated for you: copy it from the service's Environment tab into your password manager. For Docker Compose and Railway, make one on the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html) or with `head -c 36 /dev/urandom | base64 | tr '+/' '-_' | tr -d '\n='`, save it in your password manager and put it in the `.env` file below or the service's variables. A value shorter than 32 characters or one that looks typed stops the server at its start, with the reason in the container's log. You need it once more, at `/app/setup` after the deploy, and again only to recover the admin account. Without it the database cannot be opened; see [Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys).

## Docker Compose on a server of your own

The root `docker-compose.yml` runs the server, Postgres 17 and Caddy, which gets a certificate for your domain and passes requests on. On a machine with Docker and ports 80 and 443 open:

1. Point a domain (for example `embassy.example.com`) at the machine in your DNS.
2. Get the repository: `git clone https://github.com/embassys/embassy && cd embassy`.
3. Create `.env` next to `docker-compose.yml` with a generated [deploy secret](#the-deploy-secret) and your domain, and save the secret in your password manager:
   ```sh
   echo "EMBASSY_SECRET=$(head -c 36 /dev/urandom | base64 | tr '+/' '-_' | tr -d '\n=')" > .env
   echo "EMBASSY_DOMAIN=embassy.example.com" >> .env
   ```
4. `docker compose up -d`. The first run builds the image.
5. Open `https://` and your domain, and continue at `/app/setup` as above.

The database lives in the `db` volume, and its password never leaves the Compose network. To update: `git pull && docker compose up -d --build`. To back up: `docker compose exec db pg_dump -U embassy embassy > embassy.sql`.

## Railway

Until there is a Railway template for the button: create a project, add a Postgres database, then add a service from the GitHub repository (Railway builds the `Dockerfile`). In the service's variables, set `EMBASSY_SECRET` and set `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`, then generate a domain under Networking and open it.

## Google Cloud Run

See [Deploy on Google Cloud Run](deploy-cloud-run.md): a script run from Cloud Shell builds this image and creates a Cloud SQL database.

## How it runs

- **Server.** `adapters/node/vite.config.ts` bundles `adapters/node/src/index.ts` and every dependency into `dist/server.mjs` and copies the Postgres migrations beside it into `dist/drizzle`. The server is `startPostgresEmbassy` and `nodeHandler` from `@embassys/runtime-node` (`adapters/node/src/server.ts`). The image's final stage holds only those two and AWS's RDS certificate bundle (`deploy/certs/rds-global-bundle.pem`) on `node:24-slim`, running as the `node` user. The server listens on `PORT` (3000 by default; Render and Cloud Run set their own) and finishes the requests in flight when the host stops it.
- **Start.** The server starts on the first request. It applies the migrations not yet applied, holding a Postgres advisory lock so that two copies starting together take turns, then opens the database with postgres.js. A failed start shows "This server cannot start" on every page and is retried on the next request. A setting to fix (a missing or bad secret, no database) is named on the page; any other failure (the database unreachable, a certificate refused) is only logged, as `cannot start` and the error, because it may carry host names or addresses. `/health` answers 200 at once without waiting for the start (it starts the server in the background), so a slow or failed start or a database blip does not take the container out of its host's rotation.
- **Database.** `DATABASE_URL` (or `POSTGRES_URL`) names it, with its password in the address or in `PGPASSWORD`; `sslrootcert=<file>` names the only certificate authorities its certificate may chain to ([Storage](storage.md#connecting-with-tls), also on Vercel and Netlify), and the image carries AWS's RDS bundle at `/app/certs/rds-global-bundle.pem`; a direct address in `DATABASE_URL_UNPOOLED` or `POSTGRES_URL_NON_POOLING` is used for migrations when there is one. Prepared statements are off, so a transaction pooler in front works.
- **Scheduled job.** Requests run it in the background at most every five minutes, and the server also calls its own `/jobs/run` every hour (D30). A host that stops the container when idle (Render's free plan) or gives it no CPU between requests (Cloud Run's default) runs the timer only while it is awake, which is when it is needed. To let only your own scheduler run it through `/jobs/run`, set `EMBASSY_JOBS_TOKEN` (32 characters or more) on the server and on whatever calls the route; the server's own timer and `node server.mjs run-jobs` send it.
- **One-off commands.** `adapters/node/src/cli.ts` runs the functions `@embassys/runtime-node` exports for them: `node server.mjs setup-database` applies the migrations as the database's owner and prepares a role for the server that may only read and write rows (`DATABASE_ADMIN_URL`, `EMBASSY_APP_ROLE`, `EMBASSY_APP_ROLE_PASSWORD`; [Storage](storage.md#the-servers-own-role)), and `node server.mjs run-jobs` posts to `EMBASSY_JOBS_URL` once. The [AWS ECS target](deploy-aws-ecs.md) runs both in containers of their own.
- **Addresses.** The handler (`nodeHandler` in `packages/runtime-node/src/handler.ts`, which the AWS and Vercel functions also use) passes the `https://` address on when the proxy in front sets `x-forwarded-proto`.
- **Client metadata.** Assistants' client metadata documents are fetched with `@better-auth/cimd/node`, which refuses private addresses and pins the resolved one.

### Client addresses

The handler gives the server the client's address with each request (`packages/runtime-node/src/client-ip.ts`), for the deployment's own routes; Embassy limits nothing by it (D134), so limits per address belong in the proxy in front. A connection from a public address is the client. A connection from a private, loopback or shared (`100.64.0.0/10`) address comes through the host's proxy, and the last entry of `x-forwarded-for`, the one that proxy added, is used; earlier entries are whatever the client sent and are never trusted. In Docker Compose, Caddy is that proxy, and what it sees depends on how Docker forwards the published ports: with Docker's default port forwarding it sees the client, but where Docker relays them through its own proxy process it sees Docker's gateway address and every client counts as one.

## Rotate the deploy secret

Add the current value as `EMBASSY_SECRET_PREVIOUS` and set a new `EMBASSY_SECRET` (in Render's Environment tab, Railway's variables, `gcloud run services update --update-env-vars`, or `.env` followed by `docker compose up -d`), then restart. Remove `EMBASSY_SECRET_PREVIOUS` and restart once the admin page says it is no longer needed. Nobody is signed out and nothing has to be reconnected.

## Known limits and open questions

- Render asks for a payment card on the account (with a $1 check) before it creates the Blueprint's services, since the database's plan is paid. Deleting the service and the database leaves an empty Blueprint record behind.
- Render's Blueprint builds the `release` branch (D179), which holds the latest release; the admin page's **Update now** opens the service's page, where **Manual Deploy**, **Deploy latest commit** updates it ([Updating a server](updating.md#update-now)). Unverified: whether a Render service its button made from a public repository also deploys the moved branch by itself. Railway is untried, and so are client addresses behind its proxy.
- A Railway template, so that Railway gets a button too, needs a Railway account to publish it from.
- The image is built by each host from the repository; no image is published to a registry.

## Sources

- `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `render.yaml`, `README.md` (the button)
- `adapters/node/src/index.ts`, `adapters/node/src/cli.ts`, `adapters/node/src/server.ts`, `adapters/node/vite.config.ts`, `adapters/node/tests`
- `packages/runtime-node/src/postgres.ts`, `packages/runtime-node/src/handler.ts`, `packages/runtime-node/src/client-ip.ts`, `packages/runtime-node/src/setup-database.ts`, `packages/runtime-node/src/jobs-url.ts`, `packages/runtime-node/tests`, `apps/server/src/serve.ts`
- `packages/storage-postgres/src/migrate.ts`, `packages/storage-postgres/src/env.ts`, `packages/storage-postgres/src/connect.ts`
- `scripts/check.sh` (builds the server and starts it with no settings)
- Render: [Blueprint specification](https://render.com/docs/blueprint-spec), [Deploy to Render button](https://render.com/docs/deploy-to-render-button); Railway: [variables](https://docs.railway.com/guides/variables); Cloud Run: [deploying from source](https://cloud.google.com/run/docs/deploying-source-code); Caddy: [reverse-proxy command](https://caddyserver.com/docs/command-line#caddy-reverse-proxy)

## Related pages

- [Index](index.md)
- [Deploy on Vercel](deploy-vercel.md)
- [Deploy on Netlify](deploy-netlify.md)
- [Deploy on Google Cloud Run](deploy-cloud-run.md)
- [Deploy on AWS with ECS](deploy-aws-ecs.md)
- [Storage](storage.md)
- [Setup and admin](setup-and-admin.md)
- [Testing](testing.md)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-19, Docker Compose, locally: the image built from this `Dockerfile`, then `docker-compose.yml` started Postgres 17, the server and Caddy (with `localhost` as the domain and Caddy's own certificate). Over `https://localhost`, `/` redirected to `/setup` and the smoke flow passed: setup, registration, sign-in, consent, token, MCP and `read_calendar`. The three migrations were applied once, a restart applied none and stopped in under a second, and the rate-limit rows carried the address Caddy added. Without a secret or a database the server named the missing setting.
- 2026-10-21, Render button, from a public copy: Render asked for a payment card on the account before it created the Blueprint's services (the database's plan is paid), with a $1 check. With a card on file, the Blueprint created the web service (Docker, free plan) and `embassy-db` (`basic-256mb`, Postgres 18) as written; `/` redirected to `/app/setup`, and setup, the Google guide (client, connect, check), Google sign-in and ChatGPT reading the calendar through `/mcp` all worked. Deleting the service and the database leaves an empty Blueprint record behind.
