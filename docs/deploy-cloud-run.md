# Deploy on Google Cloud Run

Status: current guide. Last reviewed: 2026-10-31.

Runs the [Docker image](deploy-docker.md) on Cloud Run, with a Cloud SQL Postgres database that the deploy creates. The README's Open in Cloud Shell link runs one script, `scripts/cloud-run/deploy.sh`, which asks for one value, the deploy secret; everything else is set in the app. It replaced Google's Run on Google Cloud button (D75), which stopped at Google's first rate limit or newly turned-on API. See [Verification history](#verification-history) for the runs.

## Deploy from Cloud Shell

The README's link opens Cloud Shell with a copy of this repository and the walkthrough in `scripts/cloud-run/tutorial.md`, which:

1. asks to trust the repository, then to pick or create a Cloud project with billing turned on;
2. has one command to copy to the terminal, `bash scripts/cloud-run/deploy.sh <project>`. Cloud Shell asks to authorize it the first time.

The script then:

1. turns on Cloud Run, Cloud Build, Artifact Registry, Compute Engine, Cloud SQL and Secret Manager;
2. asks for a region (default `us-central1`) and for `EMBASSY_SECRET`: Enter makes one, shown once to save, or a pasted one is read without showing and refused, before anything is created, when the server would refuse it; see [the deploy secret](#the-deploy-secret) below;
3. gives the project's default compute service account, which builds and runs the service, the Cloud Build builder and Cloud SQL client roles;
4. creates a Cloud SQL Postgres 17 instance named after the service (`embassy-db`; the smallest shared-core machine, `db-f1-micro`, with 10 GB of storage), a database and a user with a random password, and keeps the connection string in Secret Manager as `embassy-database-url`, readable by that service account. Creating the instance takes several minutes;
5. builds the root `Dockerfile` with Cloud Build and deploys the service `embassy` (512 MiB, 1 CPU, at most 4 instances), open to everyone (Embassy does its own sign-in), with the Cloud SQL connection, `DATABASE_URL` from the secret and `EMBASSY_SECRET`;
6. prints the service's address.

Every `gcloud` call that Google refuses because of a rate limit (429) or because an API turned on moments ago has not reached all of Google yet (403 `SERVICE_DISABLED`) is tried again, waiting 5 seconds and then up to a minute between tries, for ten minutes. Any other error stops the script with Google's message, and a billing error adds the link to turn billing on. Running it again keeps what exists, so it can be run again after an error. Google's Run on Google Cloud button stopped at both of those errors ([its issue 248](https://github.com/GoogleCloudPlatform/cloud-run-button/issues/248)), which is why this script replaced it (D75).

Then open the address it printed: it sends you to `/app/setup`, where you paste the deploy secret, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as on [Cloudflare](deploy-cloudflare.md#steps), steps 6 and 7.

The database costs about $10 a month while the instance exists; Cloud Run itself costs nothing while nobody uses it, and the first request after a quiet spell waits for an instance to start.

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. Google Cloud has no hard cap; set a [budget and alerts](https://cloud.google.com/billing/docs/how-to/budgets) on the project's billing account, and cap Cloud Run's maximum instances.

### The deploy secret

`EMBASSY_SECRET` is the server's master key and its setup code: a random value of at least 32 characters. Press Enter at the prompt and the script makes one (48 random base64url characters) and shows it once: save it in your password manager before going on. Or paste a password of 32 or more characters from your password manager; one shorter, or one that looks typed (the server's `secretProblem` rule), is refused and asked for again. An `EMBASSY_SECRET` set before running the script is checked the same way. You need it once more, at `/app/setup` after the deploy, and again only to recover the admin account. Without it the database cannot be opened; see [Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys).

## Update

Press **Update now** on the admin page, or open the link again, and run the same command: Cloud Shell clones the `release` branch, which holds the latest release (D179), and the script finds the service, keeps its region, database and deploy secret, and deploys the new code without asking anything. The script sets `EMBASSY_UPDATE_URL` and `EMBASSY_UPDATE_STEPS` on the service so the admin page's button opens the link ([Updating a server](updating.md#update-now)); the first deploy sets every variable from a file, so no character of the deploy secret can split gcloud's list.

## Deploy by hand

From a clone of the repository with `gcloud` signed in, run `bash scripts/cloud-run/deploy.sh <project>`. Set `GOOGLE_CLOUD_REGION` and `EMBASSY_SECRET` to skip the questions, and `K_SERVICE` for a service name other than `embassy`.

Any other Postgres works instead of Cloud SQL: deploy with `gcloud run deploy embassy --source . --region <region> --allow-unauthenticated --set-env-vars EMBASSY_SECRET=<secret>,DATABASE_URL=<address>` instead.

## How it runs

- **Server.** The same image as every container host; see [Deploy with Docker](deploy-docker.md#how-it-runs). It listens on the `PORT` Cloud Run sets and applies migrations when the server starts.
- **Database.** Cloud Run connects to the instance through its built-in Cloud SQL connection, a Unix socket under `/cloudsql/`. The connection string has the libpq form `postgres://embassy:<password>@/embassy?host=/cloudsql/<project>:<region>:<instance>`, which `@embassys/storage-postgres` turns into a socket connection. The instance has a public address but no authorized networks, so nothing else can connect, and the password lives only in Secret Manager.
- **Scheduled job.** Requests run it in the background at most every five minutes (D30), and the image's own hourly timer also runs while an instance has CPU; no Cloud Scheduler job is needed.
- **Previews.** Cloud Run has none; each deploy replaces the running revision.

## Rotate the deploy secret

In the service's Edit and deploy new revision, Variables and secrets: add the current value as `EMBASSY_SECRET_PREVIOUS`, set a new `EMBASSY_SECRET`, and deploy. Remove `EMBASSY_SECRET_PREVIOUS` and deploy again once the admin page says it is no longer needed. Nobody is signed out and nothing has to be reconnected.

## Known limits and open questions

- The retries have only run against a stand-in `gcloud`.
- The link works only once this repository is public: Cloud Shell clones it without signing in to GitHub.
- The deploy secret is an environment variable of the service, so anyone who can view the service in the project can read it.
- Unverified: whether Cloud Run's `x-forwarded-for` puts the client last, which is the address the deployment's own routes see ([client addresses](deploy-docker.md#client-addresses)).
- A project whose organization forbids public services (domain restricted sharing) cannot use `allow-unauthenticated`; the service then answers only signed-in Google accounts of that organization.

## Sources

- `scripts/cloud-run/deploy.sh`, `scripts/cloud-run/tutorial.md`, `README.md` (the link)
- `Dockerfile`, `adapters/node/src/server.ts`, `packages/storage-postgres/src/url.ts`
- Google: [Open in Cloud Shell](https://cloud.google.com/shell/docs/open-in-cloud-shell), [Cloud Shell tutorials](https://cloud.google.com/shell/docs/cloud-shell-tutorials/tutorials), [Cloud Run and Cloud SQL](https://cloud.google.com/sql/docs/postgres/connect-run)

## Related pages

- [Index](index.md)
- [Deploy with Docker](deploy-docker.md)
- [Storage](storage.md)
- [Setup and admin](setup-and-admin.md)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-19, by hand, test project (europe-north1): with the steps the script now runs: the database scripts created and connected the instance, `gcloud run deploy --source` built and deployed the image, and the smoke flow (setup, registration, sign-in, consent, token, MCP, `read_calendar`) passed on the `run.app` address. The test service, instance and secret were deleted afterwards.
- 2026-10-21, Google's Run on Google Cloud button, test project (`europe-west1`), from a public copy: with the same database steps as hooks: setup, the Google guide and ChatGPT reading the calendar through `/mcp` all worked, after its first API listing hit a Google quota error (429) and was run again. A self-hoster on a new project then hit the 429 again and, next, Cloud Run's API "has not been used in project" right after the button had turned it on; the button stops at both ([its issue 248](https://github.com/GoogleCloudPlatform/cloud-run-button/issues/248)), which is why the script replaced it (D75).
- 2026-10-22, Cloud Shell link, from a public copy, new project with no organization (`europe-west1`): the walkthrough picked the project, the script ran once to the end with no retries needed and printed the address; setup, the Google guide (client, connect, check) and ChatGPT reading the calendar through `/mcp` worked; running the link again printed "Updating embassy in europe-west1", asked nothing and deployed a second revision at the same address with the admin account and Google settings kept. Cloud Shell's editor showed an unrelated Gemini Code Assist error.
