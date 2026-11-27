# Embassy

Embassy is a server you run yourself that lets AI assistants such as Claude and ChatGPT use people's accounts (Google Calendar, Gmail, Google Docs, Outlook mail and calendar, and Todoist today) through MCP, with each person deciding what they get. It is for teams, families and companies that want their assistants to read a calendar or send an email for them, and to ask each other for data, without handing their accounts to a third party. Several people sign in to one server and connect their own accounts; an assistant can ask another person on the server for their data or to act for them, and that person approves, narrows or denies. Every use is logged, and provider tokens stay in your database, sealed with your key.

```
 Claude, ChatGPT, …                 your Embassy server                       Google, …
 ┌───────────────┐   MCP + OAuth   ┌──────────────────────────────┐  your own   ┌──────────┐
 │   assistant   │ ──────────────▶ │ permissions · access log ·   │ ──────────▶ │ provider │
 └───────────────┘                 │ sealed tokens                │   client    └──────────┘
                                   └──────────────┬───────────────┘
                                                  │ asks
                                                  ▼
                                     a person approves or denies
                                     (web app, or Envoy's phone apps)
```

Embassy speaks the API of Envoy, Embassys' hosted service, so Envoy's phone and web apps work with it; see [Compatibility with Envoy's apps and Embassys central](docs/compatibility.md).

> In early development: expect changes between releases.

## What works

- One deploy secret; setup in the browser makes the first account the admin, and the admin page holds people, invites, Google, email, sign-in and the server's address.
- Accounts by invite with a password, or through any OpenID Connect provider the admin sets up.
- An OAuth server for assistants (client ID metadata documents and dynamic registration, consent, PKCE, refresh tokens) and an MCP endpoint at `/mcp` with Envoy's tools and MCP App card.
- Google Calendar, Gmail and Google Docs with your own OAuth client, Outlook mail and calendar with your own Microsoft Entra app, Todoist tasks with your own Todoist app, several accounts per person, and a phone's location and calendar through Envoy's apps.
- People asking each other for data: approvals with a scope and an end, confirmed writes, Allowed, Ask me or Blocked per assistant, revoking, share links, and an access log of every use.
- Storage behind one interface, with D1 and Postgres backends, and an adapter for each place it runs (below).

## Quickstart

Needs Node 22.18 or later and pnpm.

```sh
pnpm install
pnpm dev:init     # .dev.vars with a generated deploy secret, and the local D1 database
pnpm dev          # http://localhost:5173
```

Open `http://localhost:5173/app/setup`, paste `EMBASSY_SECRET` from `.dev.vars` and create the admin account. Then connect an assistant to `http://localhost:5173/mcp`, or connect Google from the admin page ([Connectors](docs/connectors.md#self-hosters-google-oauth-client)). Run every check with `bash scripts/check.sh`; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Build your own host

A deployment of its own builds the server in code with `createEmbassy`, or on Node and Postgres with `startPostgresEmbassy`, which also finds the database and applies the migrations:

```ts
import { createServer } from 'node:http';
import { nodeHandler, startPostgresEmbassy } from '@embassys/runtime-node';
import { defaultConnectors } from '@embassys/server';

const start = () =>
  startPostgresEmbassy(process.env, {
    connectors: [...defaultConnectors(), notesPlugin], // a connector of your own
    security: { throttle: (call) => (tooMany(call) ? 60 : null) },
    scale: { cache: redisCache, observe: (event) => metrics.count(event.kind) },
    hooks: { routes: (app) => app.get('/', (c) => c.html('<h1>Acme</h1>')) },
  });

createServer(nodeHandler({ start })).listen(3000);
```

`EMBASSY_SECRET` and `DATABASE_URL` come from the environment; the admin sets everything else in the app, or the deployment fixes it in code (`settings`) or with `EMBASSY_HEADLESS=1` ([Run headless](docs/headless.md)). [`examples/custom-host`](examples/custom-host) is a working host, and [Architecture](docs/architecture.md#createembassy-and-its-options) lists every option.

### Use Embassy in your own host

The public packages install like any npm package, so a host of your own lives in its own repository. Releases are published to GitHub Packages under the `@embassys` scope. Installing from there needs a GitHub token with `read:packages` in `NODE_AUTH_TOKEN` and an `.npmrc` beside the host's `package.json`:

```ini
@embassys:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Then `pnpm add @embassys/server @embassys/runtime-node` and whatever else the host imports. Before the first release, or to try a checkout, pack the packages and install the tarballs instead:

```sh
bash scripts/pack.sh ../my-host/embassy     # embassys-server-0.1.0.tgz, embassys-runtime-node-0.1.0.tgz, …
```

```yaml
# my-host/pnpm-workspace.yaml: every @embassys package, direct or not, from its tarball
overrides:
  '@embassys/server': file:embassy/embassys-server-0.1.0.tgz
  '@embassys/runtime-node': file:embassy/embassys-runtime-node-0.1.0.tgz
  # … one line for each tarball
```

Then depend on what the host imports (`"@embassys/runtime-node": "file:embassy/embassys-runtime-node-0.1.0.tgz"` and the like) and `pnpm install`. Each package is ESM JavaScript with declarations; what a host may import is each package's entry and its listed subpaths, such as `@embassys/server/testing` for tests and `@embassys/storage-postgres/migrations` for the migrations a bundle carries. A web app of your own builds with `buildWebApp` from `@embassys/web/build` ([Web app and design](docs/web-app.md#a-deployments-own-build)). The list of packages and how they are built is in [Tooling](docs/tooling.md#packages-outside-the-workspace); `scripts/check.sh` installs them this way in a throwaway project on every check.

## Deploy

Each button asks for one value, the deploy secret: open [the deploy secret page](https://embassys.github.io/embassy/deploy-secret.html), which makes a random one in your browser, copy it and save it in your password manager (or generate a password of 32 or more characters there). Render and AWS ECS generate it for you, and Cloud Run's script does when you press Enter; Vercel and Netlify stop the deploy when it is too short. After the deploy, open the new address, paste the secret at `/app/setup` and create your admin account. The buttons work only once this repository is public; each was tested from a public copy.

| Where                                    | Deploy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Database                             | Guide                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ | ------------------------------------------------- |
| Cloudflare Workers (Workers Paid, $5/mo) | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/embassys/embassy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | D1                                   | [deploy-cloudflare.md](docs/deploy-cloudflare.md) |
| Vercel                                   | [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fembassys%2Fembassy&project-name=embassy&repository-name=embassy&env=EMBASSY_SECRET&envDescription=The%20server%27s%20master%20key%3A%20a%20random%20value%20of%2032%20or%20more%20characters.%20Make%20one%20at%20embassys.github.io%2Fembassy%2Fdeploy-secret.html%20and%20keep%20it%20in%20your%20password%20manager.%20You%20paste%20it%20again%20at%20%2Fsetup%20after%20the%20deploy.&envLink=https%3A%2F%2Fembassys.github.io%2Fembassy%2Fdeploy-secret.html&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%2C%22protocol%22%3A%22storage%22%7D%5D) | Neon Postgres (free plan)            | [deploy-vercel.md](docs/deploy-vercel.md)         |
| Netlify                                  | [![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/embassys/embassy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Netlify Database                     | [deploy-netlify.md](docs/deploy-netlify.md)       |
| Render (Docker image)                    | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/embassys/embassy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Render Postgres (paid)               | [deploy-docker.md](docs/deploy-docker.md)         |
| Your own server (Docker Compose)         | `docker compose up -d`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Postgres, with Caddy for HTTPS       | [deploy-docker.md](docs/deploy-docker.md)         |
| Google Cloud Run                         | [![Open in Cloud Shell](https://gstatic.com/cloudssh/images/open-btn.svg)](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https://github.com/embassys/embassy&cloudshell_git_branch=release&cloudshell_workspace=.&cloudshell_tutorial=scripts/cloud-run/tutorial.md&show=terminal)                                                                                                                                                                                                                                                                                                                                                                                                                                              | Cloud SQL Postgres (about $10/mo)    | [deploy-cloud-run.md](docs/deploy-cloud-run.md)   |
| AWS Lambda                               | [`template.yaml`](https://raw.githubusercontent.com/embassys/embassy/main/adapters/aws/template.yaml), uploaded on CloudFormation's Create stack page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Aurora Serverless (pauses when idle) | [deploy-aws.md](docs/deploy-aws.md)               |
| AWS ECS, for a hosted service            | `cdk deploy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | RDS PostgreSQL in private subnets    | [deploy-aws-ecs.md](docs/deploy-aws-ecs.md)       |

## Documentation

- How it fits together, and `createEmbassy`'s options: [docs/architecture.md](docs/architecture.md)
- Adding a connector: [docs/connectors.md](docs/connectors.md)
- Compatibility with Envoy's apps and Embassys central: [docs/compatibility.md](docs/compatibility.md)
- Everything else: [docs/index.md](docs/index.md)
- Issues are welcome; pull requests from outside the maintainers are not taken ([CONTRIBUTING.md](CONTRIBUTING.md)). Security reports: [SECURITY.md](SECURITY.md); changes: [CHANGELOG.md](CHANGELOG.md)

## Layout

```
packages/
  auth/               sign-in and the OAuth 2.1 server for assistants and the apps (Better Auth)
  card/               Envoy's MCP App card, bundled into one HTML resource
  card-host/          test tooling: renders a card in Chromium through the MCP Apps host bridge
  central/            everything said to Embassys central and other servers (embassys-tenant/1)
  connector-device/   a person's phone as an account: location and calendar
  connector-google/   Google Calendar, Gmail and Docs with the server's own OAuth client
  connector-microsoft/ Outlook mail and calendar with the server's own Entra app
  connector-todoist/  Todoist tasks with the server's own Todoist app
  connector-sdk/      the connector interface
  core/               the permission engine: deploy secret and keys, vault, connections, access, audit
  design/             Envoy's design system: tokens, stylesheets, fonts and art
  mail/               the email a server sends, through a pluggable sender
  mcp/                the MCP server: tools from connector capabilities, and cards
  runtime-node/       running on Node: Postgres start-up, the HTTP handler, the job worker, one-off commands
  storage/            the storage interface and the contract tests every backend passes
  storage-d1/         storage on Cloudflare D1
  storage-postgres/   storage on Postgres
  storage-sql/        the storage implementation both SQL backends share
apps/
  server/             the server as one Hono app: /v1, /mcp, /api/auth, /.well-known
  web/                Envoy's web app at /app, on React 19 and TanStack Start
  live/               the on-demand end-to-end run against real deployments and assistants
adapters/
  cloudflare/         Worker entry point
  vercel/             Vercel function and its build
  netlify/            Netlify function and its build
  node/               Node server and its one-off commands: the Docker image
  aws/                Lambda Web Function on Aurora Serverless, as one CloudFormation template
examples/
  custom-host/        a host of one's own on Node and Postgres, with a connector of its own
deploy/
  aws-ecs/            AWS CDK app: ECS Fargate and RDS for a hosted service (its own install)
  certs/              AWS's RDS certificate authorities, carried by the Docker image
contracts/            Envoy's client API contract (OpenAPI, examples, catalog), copied unchanged
scripts/              checks, packing the public packages, local setup, the smoke test and the Cloud Run deploy
docs/                 the wiki
```

## License

[Apache-2.0](LICENSE).
