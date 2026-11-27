# Deploy on Cloudflare

Status: current guide. Last reviewed: 2026-10-31.

Runs the server as one Cloudflare Worker that stores everything in a D1 database. Its one setting, the deploy secret, is a Worker secret; everything else is set in the app. It needs the Workers Paid plan (D73, [below](#the-workers-paid-plan)). The Deploy to Cloudflare button is the main way in; the steps by hand are for people who change the code. This guide has been exercised locally (`vp dev` in workerd on a local D1, and `wrangler deploy --dry-run` on the build) and through the button on the test accounts; see [Known limits](#known-limits), [Verification history](#verification-history) and [Testing](testing.md).

## The Workers Paid plan

The Cloudflare account must be on Workers Paid ($5 a month). The free plan allows 10 ms of CPU time per request, and Embassy needs more: checking a password with Better Auth's scrypt takes about 100 ms, the first request in each new isolate builds the server, and the app's pages are rendered on the server. Cloudflare lets some requests over the limit through, then answers others with error 1102 ("Worker exceeded resource limits"), so a server on the free plan works at first and then fails at random. Workers Paid allows 30 seconds of CPU per request by default. In a sign-up test on the free plan, Cloudflare's analytics showed requests using a median of 10 to 15 ms and up to 100 to 400 ms of CPU, and the ones refused were cut off at exactly 10 ms ([Verification history](#verification-history)).

## Deploy with the button

The README's button opens `https://deploy.workers.cloudflare.com/?url=https://github.com/embassys/embassy`. Cloudflare then:

1. asks the self-hoster to sign in to Cloudflare (an account on Workers Paid) and to GitHub (or GitLab), and to name the Worker, the D1 database and the new repository;
2. asks for `EMBASSY_SECRET`, listed in the root `.dev.vars.example`, with the description from `cloudflare.bindings` in the root `package.json`. Cloudflare can't generate a secret or leave it out, so the README links the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html) (`site/deploy-secret.html`, D178) beside the button: it makes 48 random base64url characters in the browser to copy into the form and the self-hoster's password manager, and loads and sends nothing. A password of 32 or more characters from their password manager works too;
3. copies the whole repository into a new repository in their account, creates the D1 database and writes its ID into the copy's `wrangler.jsonc`;
4. builds and deploys with Workers Builds, which installs with pnpm and runs the root `pnpm run deploy`: the Vite build of `adapters/cloudflare`, `wrangler d1 migrations apply DB --remote`, then `wrangler deploy`, both on the built `dist/embassy/wrangler.json`.

Every later push to the copy deploys again, with any new migrations applied first. After the first deploy, open the Worker's address: it sends you to `/app/setup`, where you paste the deploy secret, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as in steps 6 and 7 below.

Cloudflare may rename the Worker in the copy, so the build names its output `embassy` whatever the Worker is called (`viteEnvironment` in `adapters/cloudflare/vite.config.ts`). Cloudflare replaces the placeholder `database_id` in the copy itself, and Workers Builds switches to the pnpm that `devEngines` names through Corepack.

The button points at the repository root because Cloudflare copies only the folder it points at, and `adapters/cloudflare` needs the workspace packages next to it. So the Worker's config, `wrangler.jsonc`, the secrets list `.dev.vars.example` and the `deploy` script sit at the root, and the adapter's Vite build reads `../../wrangler.jsonc`.

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. Cloudflare has no cap on Workers Paid, so add a [budget alert](https://developers.cloudflare.com/billing/manage/budget-alerts/) under Manage Account, Billing, Billable Usage; it emails the day after spend passes the amount.

## Deploy by hand

### You need

- A Cloudflare account on the Workers Paid plan ([above](#the-workers-paid-plan)) and `pnpm install` done in this repository.
- A Google Cloud project for your own OAuth client, if you want to connect Google. The admin page walks you through it after deploy ([Connectors](connectors.md#self-hosters-google-oauth-client)).

### Steps

Commands run from the repository root.

1. **Sign in to Cloudflare.**
   ```sh
   pnpm --filter @embassys/cloudflare exec wrangler login
   ```
2. **Create the D1 database** and put the printed ID into `wrangler.jsonc` under `d1_databases[0].database_id`. Rename the Worker there (`name`) if you like.
   ```sh
   pnpm --filter @embassys/cloudflare exec wrangler d1 create embassy
   ```
3. **Set the deploy secret**, the server's only setting. Generate it, keep a copy in your password manager, and set it as a Worker secret:
   ```sh
   node -e "console.log(crypto.getRandomValues(Buffer.alloc(32)).toString('base64url'))"
   pnpm --filter @embassys/cloudflare exec wrangler secret put EMBASSY_SECRET --config ../../wrangler.jsonc
   ```
   You need it once more, at setup, and again only to recover the admin account. Without it the database cannot be opened; see [Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys).
4. **Deploy.** This builds the Worker, creates or updates the tables from `packages/storage-d1/drizzle`, then uploads it. Run it again after pulling changes.
   ```sh
   pnpm run deploy
   ```
5. **Set it up.** Open the printed address. It sends you to `/app/setup`: paste the deploy secret, check the address, and create your account, which becomes the admin.
6. **Connect Google.** In the app's account menu, open Server admin, choose Set up Google and follow the guide; its last step connects your own account.
7. **Invite people** from the admin page, and set up your own email sender there if you don't want email to go through Embassys central ([Email](email.md)).

## Connect an assistant

Use `<address>/mcp` as the server URL; Envoy's app shows it under Connections, with a Copy button. The assistant registers itself, sends you to the server's sign-in and consent pages, and then lists `read_calendar`.

- **Claude:** add a custom connector with that URL.
- **ChatGPT:** add it as a connector or app with OAuth authentication (developer mode may be required on your plan).

Product menus change; if a step does not match, look for "custom connector" or "MCP server" in the assistant's settings.

## Rotate the deploy secret

Set the current value as `EMBASSY_SECRET_PREVIOUS` and a new one as `EMBASSY_SECRET`, then delete `EMBASSY_SECRET_PREVIOUS` once the admin page says it is no longer needed:

In the Cloudflare dashboard, under the Worker's Settings, Variables and Secrets, or with Wrangler from `adapters/cloudflare`:

```sh
pnpm exec wrangler secret put EMBASSY_SECRET_PREVIOUS --config ../../wrangler.jsonc   # the old value
pnpm exec wrangler secret put EMBASSY_SECRET --config ../../wrangler.jsonc            # a new one
# after the next request, when the admin page says so:
pnpm exec wrangler secret delete EMBASSY_SECRET_PREVIOUS --config ../../wrangler.jsonc
```

Nobody is signed out and nothing has to be reconnected.

## Local development

From the repository root:

```sh
pnpm dev:init    # .dev.vars with a generated EMBASSY_SECRET, and the local D1 database
pnpm dev         # serves http://localhost:5173
```

`pnpm dev:init` (`scripts/dev-init.ts`) copies `.dev.vars.example` to `.dev.vars` when there is none, writes a random 48-character `EMBASSY_SECRET` into it when the value is empty, and runs `pnpm --filter @embassys/cloudflare migrate:local`, which creates the local D1 database under `adapters/cloudflare/.wrangler/`; running it again keeps the secret and applies only new migrations. Open `http://localhost:5173/setup` and paste the secret from `.dev.vars`. To connect Google locally, add `http://localhost:5173/v1/connections/google/callback` to the OAuth client.

## Back up

`pnpm --filter @embassys/cloudflare exec wrangler d1 export embassy --remote --output backup.sql` writes the whole database, including sealed tokens, to a file. D1 Time Travel can also restore the database to an earlier point (30 days back on paid plans, 7 on the free plan).

## Known limits

- Deployed only through the button runs in [Verification history](#verification-history); the by-hand steps have not been run against a live account.
- Cloudflare's form shows no description for `EMBASSY_SECRET`, neither the `cloudflare.bindings` one nor the comment in `.dev.vars.example` (seen in every button run), so the README says what to paste there. The repository's "private" checkbox on the form sometimes needs a second click. Connecting GitHub for the first time dropped out of the button flow, and reopening the button link reset the form. Cloudflare's GitHub app asks for access to all repositories by default; choosing only the new one is possible on GitHub's page, though in one run the form then offered no repository until the app was installed on all of them.
- The full sign-up test (invites by email, reset and sign-in links, recovery) has not been run on Workers Paid; on the free plan it failed with error 1102 ([The Workers Paid plan](#the-workers-paid-plan)).
- The button makes a copy, not a fork, so GitHub's Sync fork does not reach it; the copy updates itself every day with its Update Embassy workflow, and the admin page's **Update now** opens it ([Updating a server](updating.md), D147, D179).
- The button's form still asks for the secret; the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html) only makes one to paste. It is published by `.github/workflows/pages.yml` once GitHub Pages is set to deploy from GitHub Actions in the repository's settings.
- The server is built once per isolate and served through `serveEmbassy` as on the other platforms ([Architecture](architecture.md#writing-an-adapter)); its CPU time counts against the first request there (part of the 10 to 400 ms above). Cold-start wall time has not been measured.
- The Worker's `scheduled` handler runs the scheduled job (D30) every hour, from `triggers.crons` in `wrangler.jsonc`; checked in workerd only, not yet on a live Worker.
- The Worker bundle is about 0.5 MB gzipped.
- A Worker can't fetch another Worker on the same Cloudflare account through its `workers.dev` address: Cloudflare answers 404 with error 1042. Two Embassy servers on one account, such as the test account's throwaway servers, then couldn't ask each other. The `global_fetch_strictly_public` flag in `wrangler.jsonc` sends every fetch out to the internet, which fixes this.

## Sources

- `wrangler.jsonc`, `.dev.vars.example` and the `deploy` script and `cloudflare.bindings` in `package.json`, at the repository root
- `site/deploy-secret.html` and `.github/workflows/pages.yml`, the deploy secret page
- `adapters/cloudflare/src/index.ts`, `apps/server/src/serve.ts`, `adapters/cloudflare/vite.config.ts`, `adapters/cloudflare/package.json`, `scripts/dev-init.ts`, `scripts/check.sh` (the dry run)
- [Deploy to Cloudflare buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
- `apps/server/src/config.ts`, `apps/server/src/settings.ts`
- `packages/storage-d1/`
- [Cloudflare D1](https://developers.cloudflare.com/d1/)

## Related pages

- [Setup and admin](setup-and-admin.md)
- [Storage](storage.md)
- [Architecture](architecture.md)
- [Auth and MCP](auth-and-mcp.md)
- [Testing](testing.md)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-18, button, test accounts: Cloudflare renamed the Worker in the copy and the build then wrote `dist/embassy_button_test/`, so the deploy found no `dist/embassy/wrangler.json`; the build now names its output `embassy` whatever the Worker is called (`viteEnvironment` in `adapters/cloudflare/vite.config.ts`). That run also showed that Cloudflare replaces the placeholder `database_id`, and that Workers Builds starts with Node 24.22 and pnpm 9.10, then switches to pnpm 12.14 through Corepack for `devEngines`. A second run on 2026-10-18, after that fix, deployed in about a minute: both migrations applied without a prompt, the address redirected to `/setup` with itself filled in, setup made the admin, and the home, admin, `/privacy` and `/terms` pages loaded.
- 2026-10-20, test account: the `global_fetch_strictly_public` flag let two Embassy Workers on one account reach each other through their `workers.dev` addresses (error 1042 before).
- 2026-10-21, button, test accounts, from a public copy: the button deployed in about a minute, and setup, the Google guide (client, connect, check) and ChatGPT reading the calendar through `/mcp` all worked. Cloudflare's GitHub app had to be installed on all of the account's repositories (choosing only some showed nothing to pick yet).
- 2026-10-21, free-plan test account: a sign-up test (setup, password sign-in, an invite by email through Embassys and accepting it, a new invite link and cancelling one, Google, ChatGPT) passed until requests began to fail with error 1102: a password reset link, Home, an old invite link, and probably a sign-in link by email and recovery. It has not been run again on Workers Paid yet. Cloudflare's analytics for that server showed requests using a median of 10 to 15 ms and up to 100 to 400 ms of CPU, and the ones refused were cut off at exactly 10 ms.
