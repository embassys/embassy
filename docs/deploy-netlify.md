# Deploy on Netlify

Status: current guide. Last reviewed: 2026-10-31.

Runs the server as one Netlify Function that serves every path, on Netlify Database, the Postgres that Netlify creates for the site on its first deploy. Its one setting, the deploy secret, is a Netlify environment variable; everything else is set in the app. This guide has been exercised locally (the adapter's tests run the handler on PGlite) and on Netlify through the CLI and the button on the test account; see [Verification history](#verification-history).

## Deploy with the button

The README's button opens Netlify's deploy flow for this repository. Netlify then:

1. asks the self-hoster to sign in to Netlify and to GitHub, and to name the new repository;
2. asks for `EMBASSY_SECRET`, with the description from `[template.environment]` in the root `netlify.toml`; see [the deploy secret](#the-deploy-secret) below;
3. copies the whole repository into a new repository in their account, then builds and deploys it;
4. creates a Netlify Database for the site during that first build and applies the migrations before the deploy goes live.

The build follows the root `netlify.toml`. Netlify installs dependencies with pnpm 12.14 (`PNPM_VERSION`), then the build command runs the Netlify adapter's `netlify-build` script with pnpm fetched by `npm exec --prefix /tmp` (npm refuses to run in a folder whose `devEngines` names pnpm). Every later push to `main` in the copy deploys again, with any new migrations applied first. After the first deploy, open the site's address: it sends you to `/app/setup`, where you paste the deploy secret, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as on [Cloudflare](deploy-cloudflare.md#steps), steps 6 and 7.

If the address shows a Netlify sign-in page instead of `/app/setup`, the team protects new sites with Team login: turn it off for production under the site's Project configuration, Access & security, Visitor access. The test account had it on for every new site.

The button points at the repository root, like Cloudflare's and Vercel's, so the adapter has the workspace packages next to it; `netlify.toml` sits at the root for the same reason. Nothing depends on the site or repository name.

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. On Netlify, keep [auto recharge](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/) off, so projects pause when the month's credits run out instead of buying more.

### The deploy secret

`EMBASSY_SECRET` is the server's master key and its setup code: a random value of at least 32 characters. Make one on the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html) or generate a password of 32 or more characters in your password manager, save it there, and paste it into the deploy form. The form takes any value, so the build checks it first (`scripts/secret-check.ts`, the server's own `secretProblem` rule, D178): one shorter than 32 characters, or one that looks typed, fails the deploy before the server goes live, and the build log says why and where to fix it (the site's Project configuration, Environment variables, then Trigger deploy). You need it once more, at `/app/setup` after the deploy, and again only to recover the admin account. Without it the database cannot be opened; see [Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys).

## How it runs

- **Function.** `adapters/netlify/vite.config.ts` bundles `adapters/netlify/src/index.ts` and every dependency into `adapters/netlify/dist/functions/embassy/server.mjs`, and writes the entry `embassy.mjs` beside it, whose `config` routes `/` and every path to the function. The publish folder, `adapters/netlify/dist/public`, holds only a note: the function answers every path before static files, and Netlify's CLI uploads nothing else (the migrations included) when that folder is empty. The function builds the server and its database client on its first request and reuses them for later requests to the same instance; a failed start (a missing secret or database) shows "This server cannot start" with the setting to fix and is retried on the next request.
- **Database.** Netlify creates Netlify Database when the root `package.json` lists `@netlify/database` (nothing imports it), and sets `NETLIFY_DB_URL` for the build and the function. `@embassys/storage-postgres` connects over postgres.js with prepared statements off. Idle connections close after 5 seconds, and the function keeps running that long after each response (Netlify's `context.waitUntil`) so they close before the instance is frozen. `DATABASE_URL` takes precedence, so any other Postgres works.
- **Migrations.** `[database.migrations]` in `netlify.toml` points Netlify at `packages/storage-postgres/drizzle`, the migrations every Postgres host uses. The build copies the numbered `.sql` files (it skips `meta/`), and Netlify applies the ones not yet applied, then makes the deploy live. Netlify's own copy goes into the site's package path, and the deploy uploads migrations only from the repository root; the button gives a site in a workspace like this one the first workspace package's path (`apps/live`), so that copy alone uploads nothing and the function finds no tables. The `netlify-build` script therefore also copies them to the root, in Netlify's layout (`.netlify/internal/db/migrations/<name>/migration.sql`, `adapters/netlify/scripts/migrations.ts`), with the names Netlify's copy uses. Nothing in the build connects to the database. Netlify keeps its own record of applied migrations, separate from the one `scripts/migrate.ts` keeps, so a database moved to another host should keep being migrated the same way or be marked as migrated first.
- **Scheduled job.** Requests run it in the background at most every five minutes (D30), so nothing wakes the database when nobody uses the site.
- **Previews.** `ignore` in `netlify.toml` skips every build that is not for production. Netlify would otherwise give a branch or deploy preview its own branch of the database, a copy of production with its people and secrets, at its own address.
- **Addresses.** Netlify passes the `https://` address to the function. Rate limits count by `context.ip`, the connection's address as Netlify sees it.
- **Client metadata.** Assistants' client metadata documents are fetched with `@better-auth/cimd/node`, which refuses private addresses and pins the resolved one.

## Deploy by hand

With the [Netlify CLI](https://docs.netlify.com/cli/get-started/), from the repository root:

1. `netlify sites:create` to create the site.
2. `netlify env:set EMBASSY_SECRET <value>` with a generated value, as in [the deploy secret](#the-deploy-secret).
3. `netlify deploy --prod --filter @embassys/netlify`. The CLI asks which workspace package to deploy without `--filter`. It builds with `netlify.toml` as above, creates the database on the first deploy and uploads the migrations, which Netlify applies before the deploy goes live.

To build locally without deploying: `pnpm --filter @embassys/netlify build`. `bash scripts/check.sh` does this and loads the result in Node.

## Rotate the deploy secret

In the site's Project configuration, Environment variables: add the current value as `EMBASSY_SECRET_PREVIOUS`, set a new `EMBASSY_SECRET`, and redeploy (Trigger deploy, Deploy project). Delete `EMBASSY_SECRET_PREVIOUS` and redeploy once the admin page says it is no longer needed. Nobody is signed out and nothing has to be reconnected.

## Known limits and open questions

- The `ignore` command has not been seen skipping a preview. Rate limits by `context.ip` are checked only in the adapter's tests.
- Migrating from the build does not work: the build machine cannot reach the database's port, which is why Netlify applies the migrations (D23).
- Netlify Database needs a credit-based plan; the Free plan has one. On Free the API refused to set an environment variable for chosen contexts only, so the secret applies to every context.
- The button makes a copy, not a fork, so GitHub's Sync fork does not reach it; the copy updates itself every day with its Update Embassy workflow, and the admin page's **Update now** opens it ([Updating a server](updating.md), D147, D179).

## Sources

- `adapters/netlify/src/index.ts`, `adapters/netlify/src/handler.ts`, `adapters/netlify/vite.config.ts`, `adapters/netlify/package.json`, `adapters/netlify/scripts/migrations.ts`, `adapters/netlify/tests/handler.test.ts`, `adapters/netlify/tests/migrations.test.ts`, `apps/server/src/serve.ts`
- `netlify.toml`, `package.json` (`@netlify/database`), `README.md` (the button), `scripts/check.sh` (the build and load check)
- `packages/storage-postgres/src/env.ts`, `packages/storage-postgres/src/connect.ts`, `packages/storage-postgres/drizzle`
- Netlify: [deploy buttons](https://docs.netlify.com/site-deploys/create-deploys/#deploy-to-netlify-button), [Netlify Database](https://docs.netlify.com/build/data-and-storage/netlify-database/), [Functions](https://docs.netlify.com/build/functions/get-started/), [ignore builds](https://docs.netlify.com/configure-builds/ignore-builds/)

## Related pages

- [Index](index.md)
- [Deploy on Vercel](deploy-vercel.md)
- [Deploy on Cloudflare](deploy-cloudflare.md)
- [Storage](storage.md)
- [Setup and admin](setup-and-admin.md)
- [Testing](testing.md)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-18, by hand, test account (Free plan): a new site, `EMBASSY_SECRET` set, then `netlify deploy --prod --filter @embassys/netlify` from a clean copy. The build created the database and the deploy record listed both migrations as applied. `/` redirected to `/setup`, and the smoke flow passed on the production address: setup, registration, sign-in, consent, token, MCP and `read_calendar`. The site and its database were then deleted. Along the way: the site first answered with Netlify's sign-in page because the team had Team login on for new sites; a deploy with an empty publish folder uploaded no migrations; and migrating from the build failed because the build machine could not reach the database's port, which is why Netlify applies them instead.
- 2026-10-21, button, test account, from a public copy: the form showed the secret's description, Netlify installed with this lockfile and pnpm 12.14, created the database and deployed the function, but the site got the package path `apps/live` and the deploy uploaded no migrations, so the server answered "This server cannot start". Rebuilding the same site with the package path set to `adapters/netlify` still uploaded none; with no package path all migrations were applied and `/` redirected to `/app/setup`. The copy to the root (above) is the fix. A second button deploy on 2026-10-21, with it, applied all 22 migrations, and setup, the Google guide (client, connect, check) and ChatGPT reading the calendar through `/mcp` all worked; the test team's Team login had to be turned off for production, as above.
