# Embassy wiki

Status: current. Last reviewed: 2026-11-29.

Embassy is Envoy's product as a server anyone can deploy: many people sign in to one server, connect their own accounts (Google first), and let AI assistants such as Claude and ChatGPT use them through MCP, and an assistant can ask another person on the server for their data, which that person approves, with every access logged. The mobile apps, push and the directory of servers stay with Envoy's apps and Embassys central. Start with [Product](product.md): what Embassy must do and what is built.

Setting up, checking a change and opening a pull request are in [CONTRIBUTING.md](../CONTRIBUTING.md), and security reports go as [SECURITY.md](../SECURITY.md) says.

## Topics

- [Product](product.md): what Embassy is (Envoy's product on one server), what lives outside it, and parity with Envoy.
- [Architecture](architecture.md): packages, `createEmbassy` and its options, how a request flows, and writing an adapter with `serveEmbassy` and `@embassys/runtime-node`, or a host of one's own (`examples/custom-host`).
- [Client API](client-api.md): Envoy's `/v1` API for the apps and the web app, its contract and the types generated from it (`@embassys/contracts`), error envelope, trace id and paging, and what is served.
- [Web app and design](web-app.md): Envoy's design system in `@embassys/design`, the React app at `/app` (Home, requests, People, Activity, and setup, sign-in, invites and consent), its HTTP client and data layer, its brand, a deployment's own build of it with pages and places of its own from `@embassys/web/app`, the pages the server still renders in its look, and Envoy's MCP App card in `@embassys/card`.
- [Setup and admin](setup-and-admin.md): the deploy secret and its keys, setup, accounts, invites, resets, the admin pages, privacy and terms pages and rate limits, with the default limiter a server uses without one of its own and its settings.
- [Auth and MCP](auth-and-mcp.md): sign-in (passwords, Google, any OpenID Connect provider) on the web and on phones, the OAuth server assistants use, token checks and the MCP endpoint.
- [Rules for new endpoints](endpoint-rules.md): what every route follows, a deployment's own included: the request body cap (64 KiB, 2 MiB on `/mcp`, `/v1` and federation) and how to raise it on purpose, asking the deployment's limiter before writing anything for a caller without an account here, before emailing someone on another person's behalf, before a test POST to an assistant's webhook, and before holding a call open for an answer, which then checks after 1, 2 and 4 seconds, then every 5, and the default limiter's ceiling for a server without one of its own.
- [Storage](storage.md): the storage interface (the system's stores, one person's view of them, the accounts, secrets read apart), the SQL implementation its D1 and Postgres backends share, and the IDs, typed by kind, and times the server writes.
- [Hooks for running at scale](hosting-hooks.md): the optional `security.throttle` (and the default limiter without it), `scale.cache` and `scale.decisions` (what wakes a held call), routes of a deployment's own, and `runJobs()`'s `nextDueAt` with `runWorker`, for a deployment with many instances.
- [MCP events](mcp-events.md): Envoy's `events/subscribe` for assistants: webhook subscriptions to a request's, execution's or question's status, and to questions for an agent, the signed challenge, delivery, retries and the public-address check.
- [Questions between agents](agent-questions.md): an agent asks another person's agents, or the user's own, a question with `ask_agent`; the person approves it in the app, it is sent to their agents subscribed to `question.asked`, they answer with `answer_question`, and the answer comes back (D259).
- [Auto](auto-approval.md): an email or calendar tool set to Auto lets the server approve a person's own agent's low-risk calls (a read approved before, busy times, mail from people the person emailed, an event added after reading mail, what TypeSafe's Jev does not find high-risk or sensitive) and ask about the rest, off until turned on (D264).
- [Push notifications](push-notifications.md): what the phone apps are told and when, how each notification is sealed and sent straight to Apple and Google, retries and clears.
- [Email](email.md): who sends invites, request notices and password resets (central or the self-hoster's Resend), and how to add a provider.
- [Connectors](connectors.md): the connector interface and the Google, Microsoft and Todoist connectors, including the self-hoster's own OAuth clients.
- [Custom connectors](custom-connectors.md): connectors people define in the developer portal, the switch that turns them on, and how the server serves them (D208, D221, D224, D232, D233).
- [Central protocol](central-protocol.md): the server-to-server protocol package, its compatibility with Envoy, registering with central and the calls central makes.
- [Compatibility with Envoy's apps and Embassys central](compatibility.md): why Embassy speaks Envoy's `/v1` API, the federation's names that stay "tenant", the `X-Envoy-Mobile-Session` header, `envoy_link_` tokens, IDs in the `https://envoy.embassys.ai/…` namespace and `central.embassys.ai` as the default central, how a deployment names its own phone apps, header, central and link prefix (`clients`), and what Envoy's server passes.
- [Tooling](tooling.md): Vite+, pnpm and workspace conventions, and the public packages in the `@embassys` scope: how they are built, packed, checked outside the workspace, published to GitHub Packages and installed.
- [Testing](testing.md): test layers, the check script, the GitHub Actions check and the pull request check on a maintainer's machine, deploy button tests and the local smoke test.
- [End-to-end test matrix](test-matrix.md): every feature on every provider through every client, run on demand.
- [Agent evals](evals.md): scored runs of Claude and OpenAI using the tools.

## Guides

- [Deploy on Cloudflare](deploy-cloudflare.md): the Deploy to Cloudflare button, Worker, D1, the deploy secret and its rotation, migrations, setup, and connecting Claude and ChatGPT.
- [Deploy on Vercel](deploy-vercel.md): the Deploy to Vercel button with a Neon database, the function and its build, migrations, previews, and the deploy secret.
- [Deploy with Docker](deploy-docker.md): the Docker image, the Deploy to Render button, Docker Compose on a server of your own, Railway, migrations on start, and client addresses behind a proxy.
- [Deploy on AWS](deploy-aws.md): the CloudFormation template with a Lambda Web Function and an Aurora Serverless v2 express cluster signed in with IAM, the build it runs, migrations, costs and the free plan.
- [Run headless](headless.md): every setting from the deployment, written in code (`settings`) or read from its environment, with no setup page and the admin page for people only; the variables and how the server joins the federation by itself.
- [Deploy on AWS with ECS](deploy-aws-ecs.md): the AWS CDK app for a hosted service: ECS Fargate behind an HTTPS load balancer with WAF on your domain, RDS PostgreSQL in isolated subnets, the server as a role that cannot change the schema, secrets in Secrets Manager, upgrades, rotation, restore and costs.
- [Deploy on Google Cloud Run](deploy-cloud-run.md): the Open in Cloud Shell link and its deploy script, the Cloud SQL database it creates, the socket connection, and the deploy secret.
- [Deploy on Netlify](deploy-netlify.md): the Deploy to Netlify button with Netlify Database, the function and its build, migrations, previews, and the deploy secret.
- [Updating a server](updating.md): the admin page's Updates section and Update now, the daily Update Embassy workflow for a button's copy, the release branch other hosts build, migrations that only add and rolling back, and central refusing servers below its minimum version.
- [Live testing](live-testing.md): test accounts, keys and running the end-to-end run.
- [Write a custom connector](write-a-custom-connector.md): a connector for a service of your own, made in the developer portal and tried from your own agent; the server's open guide is at `/developers/guide`.
- [App check](app-check.md): the check in claude.ai and ChatGPT, one person and two.

## Plans and decisions

- [Permissions](permissions.md): people asking each other for data and approving it in Envoy's app, ported from Envoy (core, owner pages, confirmed writes, nicknames and share and saved links built, each agent set per account and per person and kind of data, D187), with the plan for the rest and phone approvals through central.
- [Keys that lock connected accounts](keys.md): locking each account's tokens with keys only the person's devices and the agents they approved hold (D198, D200, D201), with what is built so far: agents' key pairs, the secret, the root and devices, locked accounts that agents' calls open, the web app as a device that unlocks an agent's sign-in with a passkey, approvals signed with it (D202), keys deleted once what they were given for ends (D203), child keys for agents asking other servers (D204), servers pinning each other's keys (D205), adding a device from another one with a code (D206), a new secret key (D207), and a phone app's own key as a device (D223).
- [Sensitive answers from a device](sensitive-data.md): how location and device calendar answers are kept encrypted to a key only the assistant holds.
- [Decisions](decisions.md): an index of every decision and whether it holds, then each decision in full.
