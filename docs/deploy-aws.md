# Deploy on AWS

Status: current guide. Last reviewed: 2026-10-31.

Embassy has two AWS targets. This page is the first, the one-template trial; the second, for a hosted service, is [Deploy on AWS with ECS](deploy-aws-ecs.md).

## Which to choose

|                                   | Lambda template (this page)                                                                                                         | ECS with CDK ([Deploy on AWS with ECS](deploy-aws-ecs.md), D63)                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| For                               | Trying Embassy, one person or a family, AWS's free plan                                                                             | A service others rely on: Embassys' hosted default server, an organization                            |
| Deploy                            | Upload one CloudFormation template in the console                                                                                   | `cdk deploy` of three stacks, an image pushed to ECR                                                  |
| Address                           | `*.on.aws`                                                                                                                          | Your domain, with an ACM certificate                                                                  |
| Database                          | Aurora Serverless express cluster: pauses when idle, reachable from the internet with IAM tokens, the server signs in as `postgres` | RDS PostgreSQL in isolated subnets, TLS only, the server runs as a role that cannot change the schema |
| Deploy secret                     | A plain variable of the function                                                                                                    | Generated in Secrets Manager, injected by ECS                                                         |
| In front                          | Nothing                                                                                                                             | AWS WAF with managed rules and a limit per address                                                    |
| First request after a quiet spell | About 20 seconds                                                                                                                    | Immediate: tasks always run                                                                           |
| Cost                              | Well under $1 a month idle                                                                                                          | About $100 a month at the defaults                                                                    |

Choose the template to try Embassy or to run it for a few people at almost no cost; choose ECS when people depend on the server, when it needs its own domain, or when its database must not be reachable from the internet.

## The Lambda template

Runs the server as a Lambda Web Function, AWS's HTTP servers on Lambda (launched 2026-10-12), on an Aurora Serverless v2 Postgres express cluster that the function signs in to with IAM tokens. One CloudFormation template, `adapters/aws/template.yaml`, creates everything and builds the code itself; it asks for one value, the deploy secret. Everything else is set in the app. Created from the template in a free-plan account in `eu-north-1` on 2026-10-19 with the CLI and on 2026-10-21 through the console's Upload page; the smoke flow passed both times, and both stacks were deleted. See Known limits.

## Deploy with the template

CloudFormation creates a stack from `adapters/aws/template.yaml`. To start it, sign in to the AWS console, open CloudFormation, choose Create stack, With new resources, Upload a template file, and pick `template.yaml` downloaded from this repository ([download](https://raw.githubusercontent.com/embassys/embassy/main/adapters/aws/template.yaml); save it with that name). There is no Launch Stack button: AWS takes a template for one only from S3, and Embassy keeps no bucket of its own (D27). Then:

1. Name the stack (for example `embassy`) and paste the [deploy secret](#the-deploy-secret) as `EmbassySecret`. Leave the other parameters as they are.
2. Tick the boxes that let CloudFormation create IAM roles and expand the template's transform, and create the stack.
3. Wait for it to finish, about 10 minutes: the build takes most of it.
4. Open the `Address` on the stack's Outputs tab. It is `/app/setup` on the function's address: paste the deploy secret, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as on [Cloudflare](deploy-cloudflare.md#steps), steps 6 and 7.

It works on AWS's free plan, which allows only express clusters and at most two of them; a cluster being deleted still counts until it is gone. Idle, the server costs well under $1 a month, the database's storage. The database pauses after 5 minutes without queries and the function scales to zero, so the first request after a quiet spell waits about 20 seconds (measured on 2026-10-19) while the database resumes and the function starts.

To update, press **Update now** on the admin page, which opens the stack in CloudFormation (`EMBASSY_UPDATE_URL`, D179), or open it there yourself: update the stack with the current template and change `Release` to any new value. The build runs again from the branch, by default `release`, which holds the latest release, and the function gets the new code.

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. AWS has no hard cap; [create a budget](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html) that emails you, and a budget action if you want it to act.

### The deploy secret

`EMBASSY_SECRET` is the server's master key and its setup code: a random value of at least 32 characters. Make one on the [deploy secret page](https://embassys.github.io/embassy/deploy-secret.html) or generate a password of 32 or more characters in your password manager, save it there, and paste it into the stack's parameters. CloudFormation refuses a shorter one before it creates anything (`MinLength: 32` on `EmbassySecret`); one that is long enough but looks typed passes there and stops the server at its start. You need it once more, at `/app/setup` after the deploy, and again only to recover the admin account. Without it the database cannot be opened; see [Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys).

## What the template creates

- **Database.** An Aurora Serverless v2 Postgres express cluster (D33): `MinCapacity` 0, so it pauses, and at most 2 capacity units, encrypted, with AWS's default of 1 day of backups. An express cluster has no VPC: it is reached through Aurora's internet access gateway over TLS, and it accepts only IAM sign-in, so there is no password anywhere. CloudFormation cannot create express clusters yet, so a small Lambda function of the stack, `DatabaseMaker`, creates it with the RDS API, and deletes it with the stack, keeping a final snapshot.
- **Build.** A CodeBuild project clones the repository's branch, installs Node 24 (checksum checked) and pnpm, bundles `adapters/aws` with the migrations and uploads the bundle as `embassy.zip` to a versioned bucket of the stack. Another small function, `Deployer`, runs the build while the stack is created or updated and hands the bundle's version to the web function; when the stack is deleted it empties the bucket.
- **Server.** The web function (`AWS::Serverless::WebFunction`, Node 24) with a public endpoint (`ApplicationManaged`: Embassy does its own sign-in), on an `*.on.aws` address. Its role may only sign in to this cluster as `postgres` (`rds-db:connect`).
- **Scheduled job.** Requests run it in the background at most every five minutes (D30); there is no scheduler to set up.

## How it runs

- **Server.** `adapters/aws/vite.config.ts` bundles `adapters/aws/src/index.ts` and every dependency into `dist/index.js`, the file the runtime loads, next to a `package.json` that makes it an ES module and the migrations in `dist/drizzle`. The server listens on the host and port in `AWS_LAMBDA_HTTP_ENDPOINT` and starts and serves the server as the Docker image does, with `startPostgresEmbassy` (its database the cluster, its password an IAM token) and `nodeHandler` from `@embassys/runtime-node`.
- **Database.** `DATABASE_HOST` and `DATABASE_REGION`, set by the template, name the cluster. `adapters/aws/src/database.ts` signs a fresh 15-minute IAM token with the function's role for each new connection (`@aws-sdk/rds-signer`), which `@embassys/storage-postgres` passes to postgres.js as the password. Connections wait up to 40 seconds, so a paused cluster has time to resume.
- **Migrations.** Applied when the server starts, under the same advisory lock as the Docker image, before it serves anything.
- **Client addresses.** The endpoint adds `x-forwarded-for` and `x-forwarded-proto`; the handler uses them as behind any proxy ([client addresses](deploy-docker.md#client-addresses)).

`scripts/check.sh` builds the bundle and starts it without a database, which must fail with the message that names `DATABASE_HOST`. The token signer has a unit test (`adapters/aws/tests/database.test.ts`); the queries are the ones the storage contract runs against Postgres.

## Rotate the deploy secret

Update the stack with the current template: put the current value in `EmbassySecretPrevious` and a new one in `EmbassySecret`. Once the admin page says the previous secret is no longer needed, update the stack again with `EmbassySecretPrevious` empty. Nobody is signed out and nothing has to be reconnected.

## Known limits and open questions

- Run only in `eu-north-1`, the one region the test account allows ([Verification history](#verification-history)).
- `cfn-lint` 1.57 does not know the web function type yet, and passes the rest.
- To revisit (D33): letting the self-hoster choose the database, such as a paid-plan cluster on the Data API instead of an express cluster, as on the other providers.
- An express cluster's address is reachable from the internet, like any hosted Postgres; only IAM tokens signed for this account sign in, and only over TLS.
- No custom domain: that needs CloudFront in front of an `IamAuth` endpoint. The [ECS target](deploy-aws-ecs.md) has one.
- The deploy secret is a plain environment variable of the function, visible to anyone who can read its configuration in the account, as on the other providers.
- A stack named like one deleted moments ago fails while that stack's cluster is still being deleted; create it again once it is gone.

## Sources

- `adapters/aws/template.yaml`, `adapters/aws/src/index.ts`, `adapters/aws/src/database.ts`, `adapters/aws/tests/database.test.ts`
- `scripts/check.sh` (builds the bundle and starts it without a database)
- AWS: [creating a Lambda Web Function](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-create.html), [AWS::Serverless::WebFunction](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-resource-webfunction.html), [Aurora Serverless v2 scaling to zero](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html), [IAM database authentication](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/UsingWithRDS.IAMDBAuth.html); Aidan Steele, [notes on Lambda Web Functions](https://awsteele.com/blog/2026/10/12/some-notes-on-lambda-web-functions.html)

## Related pages

- [Index](index.md)
- [Deploy on AWS with ECS](deploy-aws-ecs.md)
- [Deploy with Docker](deploy-docker.md)
- [Storage](storage.md)
- [Setup and admin](setup-and-admin.md)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-19 (AWS CLI) and 2026-10-21 (console Upload page), `eu-north-1` only: On 2026-10-21 the stack took about three minutes; its `Address` output (ending in `/setup`, which redirects to `/app/setup`) opened setup, and the Google guide (client, connect, check), Google sign-in and ChatGPT reading the calendar through `/mcp` all worked.
