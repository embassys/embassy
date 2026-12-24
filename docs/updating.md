# Updating a server

Status: current. Last reviewed: 2026-12-19.

How a server gets a new Embassy release, for each way of deploying, and what happens to a server that stays on an old one. A server on central (Embassys) that falls below central's minimum version is refused by every other server until it updates (D147).

## Behavior

### What the admin sees

The admin page's **Updates** section says which version the server runs, the latest release and central's minimum, from central's `GET /v1/versions` (kept for an hour; [Central protocol](central-protocol.md)). While a newer release is out, a notice at the top of the page says so; below the minimum, the notice says other servers refuse this one. A server with no central, or whose central didn't answer, says only which version it runs. Central's tenant portal warns the server's owner the same way.

### Update now

While a newer release is out, the Updates section has an **Update now** button and one sentence on what to press, when the deployment named the page that starts its update (D179). A server cannot change its own code, so the button only opens that page, and the server holds no key that could change its code. The page, for each way of deploying:

| Deployed with                        | Update now opens                                                                                                                         | Where the server learns it                                                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare, Vercel, Netlify (a copy) | The copy's Update Embassy workflow on GitHub; the admin presses **Run workflow**                                                         | Baked into the bundle when the host builds it (`scripts/copy-repository.ts`): Vercel's `VERCEL_GIT_REPO_OWNER` and `VERCEL_GIT_REPO_SLUG`, Netlify's `REPOSITORY_URL`, else the clone's `origin` (Cloudflare's Workers Builds names no repository) |
| Render                               | The service's page on Render; **Manual Deploy**, **Deploy latest commit**. A service built from a copy opens the copy's workflow instead | `RENDER_SERVICE_ID` and `RENDER_GIT_REPO_SLUG`, which Render sets (`adapters/node/src/update.ts`)                                                                                                                                                  |
| Google Cloud Run                     | The Open in Cloud Shell link; its one command updates the service                                                                        | `EMBASSY_UPDATE_URL` and `EMBASSY_UPDATE_STEPS`, set by `scripts/cloud-run/deploy.sh`                                                                                                                                                              |
| AWS Lambda                           | The stack in CloudFormation; **Update** with the current template and a new `Release`                                                    | The same variables, set by `adapters/aws/template.yaml`                                                                                                                                                                                            |

Only the repository's owner and name are kept from a git address, never a credential in it; Embassy's own repository gets no button. Without a page (Docker Compose, ECS, a host of one's own, or a copy whose host gave no repository) the section says how to update instead. A deployment names its own page with `createEmbassy`'s `update` option (`{ url, steps }`, `copyUpdate(repository)` for a copy's workflow) or the two variables, which win over what an adapter found.

### Standalone npm templates

GitHub copies with the template's Update Embassy workflow check npm daily for a newer stable release. Set the repository variable `EMBASSY_AUTO_UPDATE` to `false` to opt out. Run the workflow manually from Actions or the admin page's Update now link when available. It changes only the server dependency and lockfile. A push deploys on connected hosts. Docker and infrastructure templates require redeployment. To roll back, disable automatic updates and revert the dependency commit. Keep the database and secret.

### Deployed with a button that makes a copy (Cloudflare, Vercel, Netlify)

The following applies to full source copies, including older Cloudflare installations.

A button copies this repository into the self-hoster's GitHub account without its history, so GitHub's Sync fork can't update it (D14). The copy carries the **Update Embassy** workflow (`.github/workflows/update.yml`), which runs every day by itself and whenever the admin starts it. Vercel's copy is the exception: it leaves out the `.github` folder, so its owner adds the workflow once by hand ([Vercel](deploy-vercel.md#deploy-with-the-button)):

1. Every day at 04:17 UTC, unless the copy's repository variable `EMBASSY_AUTO_UPDATE` is `false` (Settings, Secrets and variables, Actions, Variables); or at once from **Update now**, or the copy's **Actions** tab, **Update Embassy**, **Run workflow** (D179).
2. It runs `node scripts/update.ts`, which reads the copy's version from the root `package.json`, finds the newest `vX.Y.Z` release of `embassys/embassy`, and applies what changed upstream between the two releases as a three-way patch, as one commit, "Update Embassy to vX.Y.Z (from vA.B.C)". Changes the host made to its copy, such as Cloudflare renaming the Worker in `wrangler.jsonc`, are kept.
3. It pushes the commit, and the host deploys it as it deploys any push; the server migrates its database as it starts ([Storage](storage.md)). The commit's author is the GitHub account that ran the workflow (for the daily run, the one that last changed its schedule), by its `users.noreply.github.com` address: Vercel's Hobby plan blocks a private repository's commit whose author is no account with access to the project, as the earlier workflow's `Embassy update` was. A copy whose workflow still commits as `Embassy update` takes the new `update.yml` by hand, since an update never changes workflow files.

When nothing is new it changes nothing. It never runs in `embassys/embassy` itself. Copies made before 0.16.0 carry the earlier workflow, which runs by itself only every Monday and only once `EMBASSY_AUTO_UPDATE` is `true`; an update never changes workflow files, so such a copy keeps it until its owner copies the new `update.yml` over.

The update stops, commits nothing and names the files when the copy changed the same lines as the release; update those files by hand, or deploy a new copy. Workflow files are never changed by it, since the workflow's token may not; a release that changes them says so in its notes. A copy whose version upstream has no release of is refused too.

### Built from Embassy's own repository (Render, Google Cloud Run, AWS Lambda)

These build Embassy's `release` branch, which holds only the latest release: a maintainer moves it to each release's tag ([CONTRIBUTING](../CONTRIBUTING.md#releasing)), so nothing unreleased on `main` reaches a server (D179).

- **Render:** **Update now**, or the service's **Manual Deploy**, **Deploy latest commit**. Whether Render also deploys a moved branch by itself for a service its button made from a public repository is not yet tried.
- **Google Cloud Run:** **Update now**, or open the Cloud Shell link again, and run the same command ([Deploy on Google Cloud Run](deploy-cloud-run.md#update)).
- **AWS Lambda:** **Update now**, or update the stack with the current template and a new `Release` value ([Deploy on AWS](deploy-aws.md)).

### Deployed another way

- **Docker Compose:** `git pull && docker compose up -d --build` ([Deploy with Docker](deploy-docker.md)).
- **AWS ECS:** build and push a new image and `cdk deploy` with its tag ([Deploy on AWS with ECS](deploy-aws-ecs.md)).
- **A host of one's own** on the npm packages: install the new versions ([CHANGELOG](../CHANGELOG.md)).

### Database migrations and rolling back

Each host applies the new release's migrations as it deploys it ([Storage](storage.md)), and none is ever undone. So a migration only adds: a table, an index, or a column the previous release's writes can leave out; a table or column is dropped or renamed a release after the code stopped using it. Then the previous release runs on the new schema, and a server rolls back by deploying it: the host's own rollback (Vercel's Instant Rollback, Netlify's Publish deploy on the previous one, Cloudflare's Worker versions, Render's Rollback, Cloud Run's revisions), or reverting the update commit in a copy. A copy that rolled back sets `EMBASSY_AUTO_UPDATE` to `false` until a fixed release is out, or the next day's run applies the same release again. Each backend's `additive-migrations` test fails on a migration from 0030 on that drops, renames, changes a column or adds a required column without a default, unless the test names it with the reason it is safe (D179).

A host that fails to build the update keeps the last good deploy. Cloudflare applies D1's migrations before it uploads the Worker, so a failed upload leaves the schema a release ahead, which the previous release runs on.

### Below central's minimum

Central lists a server whose `software_version` is below its minimum as `outdated` instead of `active` in its directory. Every Embassy server trusts another's signed calls only while central lists it `active` (`Directory.key`), so an outdated server can neither ask people on other servers nor be asked by them; a server that had its entry cached may take up to ten minutes to notice. Asking someone on an outdated server answers `tenant_outdated`; a server that knows it is outdated itself answers `server_outdated`. Central's email, push relay and reports still serve it. The server tells central its new version when it starts after an update (the handshake's `software_version`, read again by central's check every ten minutes), and is listed `active` again.

## Known limits and open questions

- The workflow needs GitHub Actions on in the copy and its default branch to be the one the host deploys.
- The update workflow arrived in 0.9.0: copies made before it have no workflow, so their first update is by hand (copy `.github/workflows/update.yml` and `scripts/update.ts` from this repository, or deploy a new copy).
- Only copies update by themselves; Render, Cloud Run and Lambda servers update when their admin presses Update now, and Docker Compose and ECS when their operator deploys.
- Untried on a host: Cloudflare's Workers Builds clone having an `origin` to read the copy from (without one, Cloudflare servers get no button), Vercel's and Netlify's variables naming the copy, Render's service page link and Render following the moved `release` branch by itself.
- Scheduled workflows in a public repository stop after 60 days without activity in it (GitHub emails the owner first); each update is activity, so only 60 days without a release stop it.
- A copy whose own changes clash with a release stops updating until they are resolved; GitHub emails the copy's owner when the workflow fails.

## Sources

- `scripts/update.ts`, `.github/workflows/update.yml`, `adapters/node/tests/update-script.test.ts`
- `apps/server/src/update-link.ts`, `scripts/copy-repository.ts`, each adapter's `vite.config.ts` and entry, `adapters/node/src/update.ts`, `scripts/cloud-run/deploy.sh`, `adapters/aws/template.yaml`, `render.yaml`
- `packages/storage/contract/migrations.ts`, `packages/storage-postgres/tests/additive-migrations.test.ts`, `packages/storage-d1/tests/additive-migrations.test.ts`
- `apps/server/src/routes/admin/server.ts` (`updates`, `updateState`), `apps/web/start/admin/updates.tsx`, `apps/server/tests/updates.test.ts`
- `packages/central/src/v1.ts` (`versions`), `packages/central/src/directory.ts` (`TenantStatus`, `Directory.key`), `apps/server/src/cross-server.ts`

## Related pages

- [Setup and admin](setup-and-admin.md)
- [Central protocol](central-protocol.md)
- [Decisions](decisions.md) (D14, D147, D179)
