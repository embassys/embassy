# Deploy on Vercel

Status: current guide. Last reviewed: 2026-12-19.

Runs the server as one Vercel Function on Node that serves every path, with a Postgres database. The Deploy to Vercel button adds a Neon database, Vercel's own Postgres. Its one setting, the deploy secret, is a Vercel environment variable; everything else is set in the app. This guide has been exercised locally (the built function served the smoke flow on a local Postgres 16, and the adapter's tests run it behind Node's HTTP server on PGlite) and on Vercel through the CLI and the button on the test account; see [Verification history](#verification-history).

## Deploy with the button

The README's button opens Vercel's clone flow for this repository. Vercel then:

1. asks the self-hoster to sign in to Vercel and to GitHub (or GitLab or Bitbucket), and to name the project and the new repository;
2. offers to create a Neon database for the project (free plan available) and sets its connection strings as environment variables, `DATABASE_URL` among them. Neon's form also offers Managed Better Auth, switched on by default: Embassy has its own sign-in and doesn't use it, so it can stay on or be turned off. It adds only `NEON_AUTH_BASE_URL` and `VITE_NEON_AUTH_URL`, which Embassy never reads, and Embassy gives its own sign-in its address and secret itself (`packages/auth`);
3. asks for `EMBASSY_SECRET`, with a short description and a link (`envLink`) to the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html), which makes one in the browser (D178); see [the deploy secret](#the-deploy-secret) below;
4. copies the repository into a new repository in their account, then builds and deploys it.

Vercel's copy leaves out the `.github` folder, so it has no **Update Embassy** workflow (seen on 2026-12-18; Vercel's GitHub app may not write workflow files). Add it once, on GitHub: open `https://github.com/<owner>/<copy>/new/main?filename=.github/workflows/update.yml`, paste the contents of Embassy's [update.yml](https://github.com/embassys/embassy/blob/main/.github/workflows/update.yml), and choose **Commit changes**, then **Commit changes** again. From then on the copy updates itself every day, and the admin page's **Update now** opens the workflow ([Updating a server](updating.md)). Without it, Update now opens a page GitHub says doesn't exist.

The build follows the root `vercel.json`: it installs with pnpm 12.14, fetched with `npm exec --prefix /tmp` (Vercel's own pnpm cannot read this lockfile, and npm refuses to run in a folder whose `devEngines` names pnpm, so it runs from `/tmp`), then runs the Vercel adapter's `vercel-build` script, which bundles `adapters/vercel` into `.vercel/output` (Vercel's Build Output API) and applies the Postgres migrations. Every later push to `main` in the copy deploys again, with any new migrations applied first. After the first deploy, open the project's address: it sends you to `/app/setup`, where you paste the deploy secret, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as on [Cloudflare](deploy-cloudflare.md#steps), steps 6 and 7.

The button points at the repository root, like Cloudflare's, so the adapter has the workspace packages next to it; `vercel.json` sits at the root for the same reason. Nothing depends on the project or repository name.

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. On Vercel Pro, [Spend Management](https://vercel.com/docs/spend-management) (the team's Settings, Billing) can pause the project at an amount; the Hobby plan stops at its included usage.

### The deploy secret

`EMBASSY_SECRET` is the server's master key and its setup code: a random value of at least 32 characters. Make one on the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html), linked from the deploy form, or generate a password of 32 or more characters in your password manager; save it there, and paste it into the deploy form. The form takes any value, so the build checks it first (`scripts/secret-check.ts`, the server's own `secretProblem` rule, D178): one shorter than 32 characters, or one that looks typed, fails the deploy before the server goes live, and the build log says why and where to fix it (the project's Settings, Environment Variables, then Redeploy). You need it once more, at `/app/setup` after the deploy, and again only to recover the admin account. Without it the database cannot be opened; see [Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys).

## How it runs

- **Function.** `adapters/vercel/vite.config.ts` bundles `adapters/vercel/src/index.ts` and every dependency into one file, `.vercel/output/functions/index.func/index.mjs`, on the `nodejs24.x` runtime, and routes every path to it (`.vercel/output/config.json`). The function builds the server and its database client on its first request and reuses them for later requests to the same instance; a failed start (a missing secret or database) shows "This server cannot start" with the setting to fix and is retried on the next request.
- **Database.** `@embassys/storage-postgres` over postgres.js. Requests use `DATABASE_URL` (Neon's pooled address), or `POSTGRES_URL` if that is all there is (Supabase's integration sets it). Prepared statements are off because the pooler does not keep them. Idle connections close after 5 seconds, and the function keeps running that long after each response so they close before Vercel suspends the instance.
- **Migrations.** `packages/storage-postgres/scripts/migrate.ts` runs at the end of each build, over the direct address when there is one (`DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`). Applied migrations are skipped. A build without a database fails with "No database".
- **Scheduled job.** Requests run it in the background at most every five minutes (D30), so it needs no cron, which Vercel's free plan limits to once a day.
- **Previews.** `ignoreCommand` in `vercel.json` (`[ "$VERCEL_ENV" = preview ]`) skips preview builds, so branches and pull requests in the copy never build against the shared database. Until 0.71.1 it was `[ "$VERCEL_ENV" != production ]`, which Vercel's Ignored Build Step also ended for every push to the production branch, though the step saw `VERCEL_ENV=production` (seen on 2026-12-19): only the button's first deploy went out, so a copy never deployed an update. A copy's next update brings the new command, and that update deploys, since Vercel runs the command of the commit it builds.
- **Addresses.** Vercel ends TLS in front of the function and sets `x-forwarded-proto`; the handler (`nodeHandler` from `@embassys/runtime-node`) passes the `https://` address on to the server. Rate limits count by `x-real-ip`, which Vercel sets from the connection and the handler gives the server with each request.
- **Client metadata.** Assistants' client metadata documents are fetched with `@better-auth/cimd/node`, which refuses private addresses and pins the resolved one.

## Deploy by hand

With the [Vercel CLI](https://vercel.com/docs/cli), from the repository root:

1. `vercel link` to create the project.
2. Add a Neon database from the project's Storage tab in the dashboard (or `vercel integration add neon`), connected to Production.
3. `vercel env add EMBASSY_SECRET production` with a generated value, as in [the deploy secret](#the-deploy-secret).
4. `vercel deploy --prod`. Vercel builds with `vercel.json` as above.

Any Postgres works instead of Neon: set `DATABASE_URL` (and a direct `DATABASE_URL_UNPOOLED` if the address goes through a transaction pooler) in the project's environment variables.

To build locally without deploying: `pnpm --filter @embassys/vercel build`. `bash scripts/check.sh` does this and loads the result in Node.

## Rotate the deploy secret

In the project's Settings, Environment Variables: add the current value as `EMBASSY_SECRET_PREVIOUS`, set a new `EMBASSY_SECRET`, and redeploy (environment variables reach a deployment only when it is built). Delete `EMBASSY_SECRET_PREVIOUS` and redeploy once the admin page says it is no longer needed. Nobody is signed out and nothing has to be reconnected.

## Known limits and open questions

- Rate limits by `x-real-ip` have not been checked on Vercel, only in the adapter's tests.
- The production address is public; Vercel Authentication covers previews only.
- Neon's free plan suspends the database when idle; the first request after that waits for it to wake.
- The button makes a copy, not a fork, so GitHub's Sync fork does not reach it; once its Update Embassy workflow is added (above), the copy updates itself every day, and the admin page's **Update now** opens it ([Updating a server](updating.md), D147, D179).
- The function runs in Vercel's default region, and Neon asks for a region when it creates the database. Keeping them close is up to the self-hoster.

## Sources

- `adapters/vercel/src/index.ts`, `packages/runtime-node/src/handler.ts`, `packages/runtime-node/src/postgres.ts`, `adapters/vercel/vite.config.ts`, `adapters/vercel/package.json`, `adapters/vercel/tests/handler.test.ts`
- `vercel.json`, `README.md` (the button), `scripts/check.sh` (the build and load check)
- `packages/storage-postgres/src/env.ts`, `packages/storage-postgres/scripts/migrate.ts`
- Vercel: [Deploy Button source](https://vercel.com/docs/deploy-button/source), [environment variables](https://vercel.com/docs/deploy-button/environment-variables), [Build Output API](https://vercel.com/docs/build-output-api/primitives)

## Related pages

- [Index](index.md)
- [Deploy on Cloudflare](deploy-cloudflare.md)
- [Storage](storage.md)
- [Setup and admin](setup-and-admin.md)
- [Testing](testing.md)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-18, by hand, test account (Hobby plan): a project with `vercel.json` as committed, a Neon database (free plan, region `iad1`) connected to Production through the API, `EMBASSY_SECRET` set, then `vercel deploy --prod` from a clean copy. The install fetched pnpm 12.14, the build used the prebuilt `.vercel/output`, the migrations ran on Neon over `DATABASE_URL_UNPOOLED`, and the production address was public (Vercel Authentication covers previews only). `/` redirected to `/setup`, which suggested the `https://` address, and the smoke flow passed: setup, registration, sign-in, consent, token, MCP and `read_calendar`. The project and database were then deleted. The Neon integration set `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `POSTGRES_URL`, `POSTGRES_URL_NON_POOLING` and the `PG*` variables.
- 2026-10-21, button, test account (Hobby plan), twice, from a public copy: the form offered Neon as a required step (free plan, region chosen on the form, here `iad1`) and showed the secret's description; the deploy succeeded, `/` redirected to `/app/setup` with the address filled in, and setup, the Google guide (client, connect, check) and ChatGPT reading the calendar through `/mcp` all worked.
- 2026-12-18, button, a new Vercel account (Hobby plan) signed in with a new GitHub account, Embassy 0.70.1: Vercel asked for the clone settings again after its first sign-in (choosing the README's button again restored them) and held the first build until a code it emailed was entered. Neon's form offered Managed Better Auth switched on; it was turned off. Setup, the Google guide with a client in a new project (created on the console's New Project page, since Cloud Shell asked the new Google account for a phone check), listing on Embassys, ChatGPT through `/mcp`, and the iPhone app signing in by the server's name and approving a calendar write all worked.
