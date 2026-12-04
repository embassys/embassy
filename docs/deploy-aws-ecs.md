# Deploy on AWS with ECS

Status: current guide. Last reviewed: 2026-12-04.

The production-grade AWS target (D63): an AWS CDK app in TypeScript, `deploy/aws-ecs`, that runs the repository's Docker image on ECS Fargate (ARM64) behind an HTTPS load balancer with AWS WAF, on RDS PostgreSQL in isolated subnets, in one account and region. It is the shape Embassys runs its hosted default server on, and any self-hoster can deploy it. It costs about $100 a month at its defaults; for a free trial, the [Lambda template](deploy-aws.md) costs well under $1. [Deploy on AWS](deploy-aws.md) says when to choose which.

This target has only been synthesized and its image run locally; it has not been deployed to an AWS account yet. See [Known limits](#known-limits-and-open-questions) and [Verification history](#verification-history).

## What it creates

Three stacks, and two more with `baseline`, named after `name` in the configuration (`embassy` below):

- **`embassy-registry`**: an ECR repository for the image, with immutable tags, scanning on push, KMS encryption and the last 30 images kept; optionally the role GitHub Actions deploys with.
- **`embassy-certificate`**, only when the configuration names no certificate: an ACM certificate for the domain, validated by DNS.
- **`embassy`**:
  - **Network.** A VPC over two or three zones with public subnets (the load balancer and the tasks) and isolated subnets with no route out (the database). No NAT gateway: the tasks get public addresses to reach Google, central and the AWS APIs over HTTPS, and their security group admits only the load balancer on port 3000. With `network.natGateways` of 1 or more, the tasks run in private subnets behind NAT instead. The default security group is emptied.
  - **Database.** RDS PostgreSQL 17 (or 16) in the isolated subnets: not public, `rds.force_ssl` on and TLS 1.2 at least, SCRAM passwords, storage encrypted with the stack's KMS key and growing on its own up to `maxAllocatedStorageGiB`, daily backups kept `backupRetentionDays`, a final snapshot when deleted, deletion protection unless turned off, RDS's `rds-ca-rsa2048-g1` certificate authority, minor versions applied in the maintenance window, and its log in CloudWatch.
  - **Secrets.** Secrets Manager generates `EMBASSY_SECRET` (a JSON secret, `{"current": …}`), the database owner's password and the server role's password, all encrypted with the stack's KMS key. None is in a template, the configuration or a plain environment variable: ECS reads them when a task starts. `EMBASSY_SECRET` and the owner's secret are kept if the stack is deleted.
  - **Database setup.** A one-off ECS task, `embassy-setup`, with its own task and execution roles, runs `node server.mjs setup-database` as the database owner (`embassy_admin`, RDS's master user): it applies the migrations under the same advisory lock as every other host, then creates or updates the server's role, `embassy_app`, with only the right to read and write rows, and exits. The role's password is sent as a SCRAM verifier, so it never reaches the database's logs. Only this task's execution role can read the owner's secret; the server's task definition does not name it. Each deploy that changes `imageTag` (and the first) runs it before the service updates: a CDK trigger invokes a small Lambda function, `SetupRunner`, which starts the task, waits for it and fails unless it exits with 0, and a failure fails the deploy, which CloudFormation rolls back before any server task changes. Its own security group may reach only HTTPS and the database.
  - **Server.** An ECS Fargate service of `desiredCount` tasks (two by default, in different zones), scaled up to `maxCount` when CPU stays above 60%, replaced one at a time and rolled back by ECS if a deploy fails. Each task runs one container, `server`, with a read-only file system, as `embassy_app`. It owns no table, so it cannot drop or disable the trigger that keeps the audit trail append-only, and it has no `UPDATE` or `DELETE` on `audit_events` either, as Envoy revokes them. On start it only checks that every migration is applied. Its own task role allows no AWS API.

    Setup and server connect with `sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem`: the image carries AWS's RDS certificate bundle, and the database's certificate is checked against those authorities only and against the host name.

  - **Load balancer.** Internet-facing, in the public subnets, dropping invalid headers, with a 120-second idle timeout (a tool call may wait a minute for its owner). HTTPS on 443 with the ACM certificate and the `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` policy forwards requests for the domain to the server and answers anything else with 404; HTTP on 80 only redirects to HTTPS. Health checks call `/started` (D247), which answers as soon as the process serves, without waiting for the database.
  - **Firewall.** AWS WAF on the load balancer: a block for any address over `firewall.requestsPer5Minutes` requests in five minutes, then AWS's IP reputation list, common rule set and known bad inputs. Four common rules only count, as on Envoy, because MCP requests and drafted emails are large and carry HTML and URLs, and some MCP clients send no User-Agent.
  - **Scheduled job.** EventBridge Scheduler starts a small task every hour that runs `node server.mjs run-jobs`, a POST to `https://<domain>/jobs/run` (D30). The server's own hourly timer still runs in each task too.
  - **Logs and alarms.** The containers log to `/embassy/embassy`, encrypted, for `logRetentionDays`. Alarms go to an SNS topic, encrypted, emailed to `alarmEmail` when set: no healthy task for three minutes, 5xx answers from the server or the load balancer, a failed start or unhandled error in the log, task memory, database CPU, memory and free storage, a deploy ECS rolled back, and any container that exits with an error (the setup, the job or the server). A failed start shows visitors only "This server cannot start" with a setting to fix, if that is the cause; any other reason (the database unreachable, a certificate refused) is only in the log.
  - **Optional.** AWS Backup of the database every day (`backup.retentionDays`), in a vault encrypted with the stack's key; [request logs](#request-logs); a Route 53 address record when `hostedZone` is set.
- **`embassy-baseline`**, only with `baseline`: the [account's security baseline](#account-baseline).
- **`embassy-budget`**, only with `baseline`, in `us-east-1`: the account's monthly budget.

### Request logs

Off by default, because they are personal data: they keep each visitor's IP address, the addresses they asked for and when, and Embassy otherwise keeps no client address. Turn them on to look into an incident or an attack, for as short a time as that needs:

- `accessLogDays`: the load balancer's access logs, in an S3 bucket of the stack that is encrypted (SSE-S3, the only encryption load balancer logs support), blocks public access, refuses plain HTTP and deletes each log after that many days (at most 90; 14 is enough for most incidents).
- `firewall.logDays`: every request WAF sees, in a CloudWatch log group encrypted with the stack's key, with the `authorization` and `cookie` headers redacted.

Whoever runs the server is responsible for these logs as for any personal data: say so in the server's privacy page, keep them no longer than needed, and remember they leave with the bucket only when it is emptied (the bucket is kept when the stack is deleted).

### Account baseline

With `baseline` (`monthlyBudgetUsd`, optionally `budgetEmail` and `trailDays`), two more stacks set up what an account running a service needs, as Envoy's stacks do. Embassys turns it on for its hosted servers' accounts; leave it off in an account that already has these, since GuardDuty allows one detector per account and region, and a second trail or analyzer only costs more.

- **`embassy-baseline`**: a CloudTrail trail for every region with global service events, its log files encrypted with a KMS key of the stack (rotated yearly), validated with digest files, in a private, versioned S3 bucket that keeps them `trailDays` (365 by default); GuardDuty, with RDS login monitoring; and IAM Access Analyzer for the account. EventBridge rules send to the server stack's alarm topic: GuardDuty findings of severity 7 or more, new Access Analyzer findings, any use of the root user, and CloudTrail stopped, deleted or changed.
- **`embassy-budget`**, in `us-east-1` because AWS Budgets has no CloudFormation resources in `eu-north-1` and some other regions: a monthly cost budget for the whole account that emails `budgetEmail` (or `alarmEmail`) when 80% is spent and when the month is forecast to go over.

`cdk deploy --all` deploys both; `us-east-1` must be bootstrapped too (`cdk bootstrap aws://<account>/us-east-1`).

## Deploy

Set a spending limit on your host too: the server's own limits cap what one account or other server can do (D136, [Setup and admin](setup-and-admin.md#rate-limits)), not the total. With `baseline`, the stack makes the account's monthly budget ([above](#account-baseline)); without it, [create a budget](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html).

### You need

- An AWS account and the AWS CLI signed in to it with rights to deploy CloudFormation (an administrator, or the CDK bootstrap roles).
- Docker with `buildx`, Node 22.18 or later and pnpm, and this repository with `pnpm --dir deploy/aws-ecs install` run. The CDK app is outside the repository's pnpm workspace, with its own lockfile, so the root `pnpm install` does not install the AWS CDK.
- A domain whose DNS you can change. Route 53 is optional; any provider works (Cloudflare, for example).

Commands below run from the repository's root; `cdk` is `pnpm --dir deploy/aws-ecs exec cdk`.

### Steps

1. **Configure.** Copy `deploy/aws-ecs/embassy.config.example.json` to `deploy/aws-ecs/embassy.config.json` (it is ignored by git) and set at least `region`, `availabilityZones`, `domain`, `imageTag` and `alarmEmail`. If you already have an issued ACM certificate for the domain in that region, set `certificateArn`; if the domain is in Route 53, set `hostedZone` (`id` and `name`). Every field is described in `deploy/aws-ecs/src/config.ts`; `pnpm --dir deploy/aws-ecs run synth` checks the file and lists every problem at once.
2. **Bootstrap CDK** once per account and region: `cdk bootstrap aws://<account>/<region>` (and `us-east-1` too with `baseline`).
3. **Create the repository**: `cdk deploy embassy-registry`. Its output `RepositoryUri` is where the image goes.
4. **Build and push the image** for ARM64, tagged with `imageTag`:

   ```sh
   uri=<RepositoryUri>
   aws ecr get-login-password --region <region> | docker login --username AWS --password-stdin "${uri%%/*}"
   docker buildx build --platform linux/arm64 -t "$uri:v1" --push .
   ```

5. **Certificate** (skip with `certificateArn`): `cdk deploy embassy-certificate`. With `hostedZone`, it validates itself. Otherwise CloudFormation waits until you add the validation record; while it waits, print it with

   ```sh
   arn=$(aws acm list-certificates --region <region> --query "CertificateSummaryList[?DomainName=='<domain>'].CertificateArn | [0]" --output text)
   aws acm describe-certificate --region <region> --certificate-arn "$arn" --query 'Certificate.DomainValidationOptions[0].ResourceRecord'
   ```

   and add that CNAME at your DNS provider (on Cloudflare, DNS only). The stack finishes a few minutes after the record resolves. CloudFormation cannot put the record in the stack's outputs because the certificate is not created until it is issued; the stack's events show it too.

6. **Deploy the server**: `cdk deploy embassy` (with `baseline`, `cdk deploy --all`). It takes about 20 minutes, most of it the database; the database setup runs before the service starts, and its log is in the log group's `setup/` streams. The outputs are `LoadBalancerDnsName`, `Address`, `EmbassySecretArn`, `SetupRunnerName` and the names to operate it.
7. **Point the domain at the load balancer**: a CNAME from the domain to `LoadBalancerDnsName` (with `hostedZone`, the stack created an alias record). On Cloudflare, keep it DNS only: proxied, every visitor would reach WAF's per-address limit and the server's rate limits as one of Cloudflare's addresses.
8. **Confirm the alarm email** AWS sends to `alarmEmail`.
9. **Set up the server.** Read the deploy secret once and save it in your password manager:

   ```sh
   aws secretsmanager get-secret-value --secret-id <EmbassySecretArn> --query SecretString --output text \
     | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).current + "\n")'
   ```

   Open `Address` (`https://<domain>/app/setup`), paste it, check the address and create your account, which becomes the admin. Then follow the admin page (Google, invites, email) as on [Cloudflare](deploy-cloudflare.md#steps), steps 6 and 7.

Until the domain points at the load balancer, the hourly job fails and its alarm emails you; it stops once the address resolves.

### Headless

To set the server up from the configuration instead of step 9 ([Run headless](headless.md), D66), add `headless` to `embassy.config.json`: `environment` holds the plain `EMBASSY_*` settings, and `secrets` names a Secrets Manager secret for each secret one (`EMBASSY_OIDC_CLIENT_SECRET`, `EMBASSY_GOOGLE_CLIENT_SECRET`, `EMBASSY_RESEND_API_KEY`, `EMBASSY_CENTRAL_API_KEY`) by its complete ARN, with `field` for a key in a JSON secret. The stack sets `EMBASSY_HEADLESS=1` and `EMBASSY_PUBLIC_URL` from `domain`, and lets the task's execution role read the secrets named; a secret encrypted with your own KMS key also needs that role allowed to decrypt with it. The schema refuses a secret in `environment` and the variables the stack sets itself.

```json
"headless": {
  "environment": {
    "EMBASSY_OIDC_ISSUER": "https://auth.example.com",
    "EMBASSY_OIDC_CLIENT_ID": "client_123",
    "EMBASSY_OIDC_LABEL": "Example",
    "EMBASSY_CENTRAL_NAME": "example"
  },
  "secrets": {
    "EMBASSY_OIDC_CLIENT_SECRET": { "arn": "arn:aws:secretsmanager:eu-north-1:123456789012:secret:embassy/settings-AbC123", "field": "oidc" },
    "EMBASSY_CENTRAL_API_KEY": { "arn": "arn:aws:secretsmanager:eu-north-1:123456789012:secret:embassy/settings-AbC123", "field": "central" }
  }
}
```

### Deploy from GitHub Actions

With `github` in the configuration (`repository`, and `environment` for the GitHub environment the job runs in), `embassy-registry` adds an OIDC provider (or uses `oidcProviderArn`) and a role, output as `DeployRoleArn`, that only that repository's jobs in that environment (or on `main`) can assume. It can push and inspect images in the repository and assume the CDK bootstrap roles, which apply the change; it changes nothing itself. A workflow signs in with `aws-actions/configure-aws-credentials` and that role, builds and pushes a new tag, and runs `cdk deploy embassy` with it.

## Costs

Approximate monthly list prices in `eu-north-1` at the defaults (October 2026; check the [AWS Pricing Calculator](https://calculator.aws/) for yours):

| Item                                                               | Default                                        | About a month  |
| ------------------------------------------------------------------ | ---------------------------------------------- | -------------- |
| ECS Fargate (ARM64)                                                | 2 tasks of 0.5 vCPU and 1 GB                   | $29            |
| RDS PostgreSQL                                                     | `db.t4g.small`, single zone, 20 GB gp3         | $28            |
| Application Load Balancer                                          | hours and a little traffic                     | $20            |
| Public IPv4 addresses                                              | 2 for the load balancer, 1 per task            | $15            |
| AWS WAF                                                            | the web ACL, 4 rules, under a million requests | $10            |
| KMS, Secrets Manager, CloudWatch alarms and logs, the setup runner |                                                | $5             |
| **Total**                                                          |                                                | **about $105** |

To spend less: one task (`desiredCount` 1, about $22 less, but every deploy and every replaced task interrupts the server for a minute) and `db.t4g.micro` (about $13 less). To be sturdier: `multiAz` on the database (doubles its cost), `backup`, and NAT gateways if the tasks must not have public addresses (about $35 each plus traffic). The hourly job and the setup task run for seconds and cost cents. The baseline adds GuardDuty (a few dollars a month for a small account, by events analysed), the trail's S3 storage and KMS key (about $1), and nothing for the first trail's management events, Access Analyzer's account analyzer or the budget.

## Upgrade

Build and push a new image tag (step 4), set `imageTag` to it, and `cdk deploy embassy`. The setup task runs first with the new image (new migrations, under the lock, and the role's grants for new tables); if it fails, the deploy fails and nothing else changes. Then ECS starts new server tasks next to the old ones and stops the old ones once the new ones are healthy. If the new tasks never become healthy, ECS rolls the service back to the previous task definition, but migrations already applied stay, so the previous release must run on the new schema; the alarm for a rolled-back deploy says so. To update the infrastructure itself, pull this repository and deploy again.

A new major Postgres version: take a manual snapshot, then change `database.postgresVersion` and deploy; RDS upgrades in place, which takes the database offline for some minutes. Not yet tried.

## Rotate secrets

### The deploy secret

The server opens its data key with `EMBASSY_SECRET` and, during a rotation, with `EMBASSY_SECRET_PREVIOUS`, rewrapping it under the new one ([Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys)). Nobody is signed out and nothing has to be reconnected. With the ARN from `EmbassySecretArn`:

This is the safe order with ECS, which reads secrets only when a task starts and refuses to start one whose secret lacks a key the task definition names: `EMBASSY_SECRET_PREVIOUS` is in the task definition only while `secretRotation` is true, so the secret never needs an empty value, and tasks always start with a value that opens the data key.

1. Make a new value and keep the old one as `previous`, without printing either, then deploy with `"secretRotation": true` in the configuration right away (a task that starts in between would have only the new value and could not start until the deploy):

   ```sh
   arn=<EmbassySecretArn>
   aws secretsmanager get-secret-value --secret-id "$arn" --query SecretString --output text \
     | node -e 'const s = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({ current: require("crypto").randomBytes(32).toString("hex"), previous: s.current }))' \
     | aws secretsmanager put-secret-value --secret-id "$arn" --secret-string file:///dev/stdin
   cdk deploy embassy
   ```

2. Read the new value once (step 9 above) and replace the old one in your password manager.
3. When the admin page says the previous secret is no longer needed, set `"secretRotation": false` and deploy, then drop `previous` from the secret:

   ```sh
   aws secretsmanager get-secret-value --secret-id "$arn" --query SecretString --output text \
     | node -e 'const s = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({ current: s.current }))' \
     | aws secretsmanager put-secret-value --secret-id "$arn" --secret-string file:///dev/stdin
   ```

The order matters: ECS refuses to start a task whose secret lacks a key the task definition names.

### The database passwords

- **The server's role.** Put a new value in the secret (`DatabaseAppPassword` in the stack's resources), run the setup, which sets it on the role, and replace the tasks: `aws secretsmanager put-secret-value --secret-id <arn> --secret-string "$(openssl rand -hex 24)"`, then `aws lambda invoke --function-name <SetupRunnerName> /dev/stdout` (it answers with the task once the setup succeeded), then `aws ecs update-service --cluster embassy --service embassy --force-new-deployment`. Between the setup and the end of the deploy, old tasks' new connections fail, so a few requests may fail.
- **The owner.** Change it in RDS and in its secret together: `pw=$(openssl rand -hex 24)`, `aws rds modify-db-instance --db-instance-identifier embassy --master-user-password "$pw" --apply-immediately`, then update the secret's `password` field to `$pw` (the secret is JSON; keep its other fields). Nothing else changes: only the setup task uses this password, and it reads it each time it runs.

## Back up and restore

RDS keeps daily snapshots and the write-ahead log for `backupRetentionDays`, so the database can be restored to any second in that window; with `backup`, AWS Backup also keeps a daily copy for `backup.retentionDays`. Deleting the stack (after turning deletion protection off) leaves a final snapshot, `EMBASSY_SECRET` and the owner's secret.

To put the database back as it was at a time: restore it beside the current one, then swap their names, so the stack, whose resource is the instance named `embassy`, and the tasks, which connect to `embassy`'s address, use the restored one.

1. Stop the server: `aws ecs update-service --cluster embassy --service embassy --desired-count 0` (and expect the hourly job's alarm meanwhile).
2. Restore with the current instance's settings, read from `aws rds describe-db-instances --db-instance-identifier embassy`:

   ```sh
   aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier embassy \
     --target-db-instance-identifier embassy-restored --restore-time 2026-10-20T09:00:00Z \
     --db-subnet-group-name <DBSubnetGroupName> --vpc-security-group-ids <VpcSecurityGroupId> \
     --db-parameter-group-name <DBParameterGroupName> --db-instance-class db.t4g.small \
     --no-publicly-accessible --deletion-protection --copy-tags-to-snapshot \
     --ca-certificate-identifier rds-ca-rsa2048-g1 --enable-cloudwatch-logs-exports postgresql
   aws rds wait db-instance-available --db-instance-identifier embassy-restored
   ```

   From an AWS Backup recovery point, `aws backup start-restore-job` with the same settings does the same.

3. Swap the names, waiting for each: `aws rds modify-db-instance --db-instance-identifier embassy --new-db-instance-identifier embassy-old --apply-immediately`, then the same from `embassy-restored` to `embassy`.
4. Run the setup on the restored database, which sets the server role's current password and grants (the restored one has the older ones): `aws lambda invoke --function-name <SetupRunnerName> /dev/stdout`. Then start the server: `cdk deploy embassy` (or `--desired-count 2`). If `EMBASSY_SECRET` was rotated after the time you restored to, start with the old value as in a rotation.
5. When the restored server is right, turn off deletion protection on `embassy-old` and delete it.

Not yet tried on AWS.

## Run it locally

`bash deploy/aws-ecs/local/check.sh` builds the image and runs it with `deploy/aws-ecs/local/compose.yaml` the way the task definitions do (the setup first, to completion, as the deploy's trigger runs it): the same commands and settings, against a Postgres 17 that accepts only TLS, with a certificate from a throwaway certificate authority mounted where the image keeps the RDS bundle. It checks that `setup` migrates and prepares `embassy_app` and runs again on the same database, that the server starts as `embassy_app` on TLS connections only and answers, that `embassy_app` cannot drop or disable the audit trigger, change or delete audit events, or create or alter tables, that a connection without TLS, a certificate from another authority and a host name the certificate does not cover are all refused, and that `run-jobs` reaches `/jobs/run`. Passwords and the deploy secret are random and never printed. It needs Docker with Compose (or `DOCKER_COMPOSE` naming a `docker-compose` binary).

## Known limits and open questions

- Not deployed to AWS yet. `scripts/check.sh` synthesizes the stacks on every change, with CDK's CloudFormation validation, and `deploy/aws-ecs/tests/stack.test.ts` checks them; `local/check.sh` runs the image. Unverified until a first deploy: the whole stack creating cleanly, the setup trigger and its runner, secrets on Fargate, WAF's counted rules against real assistants' traffic, alarms firing, the restore and major-upgrade procedures, and costs.
- The setup runs on the first deploy and when `imageTag` changes; a deploy that changes only the infrastructure updates the service without it, which needs none, and the procedures above that need it outside a deploy invoke `SetupRunner`. The runner is checked by unit tests with a fake ECS; its use of the Lambda runtime's own AWS SDK from an ES module, and the trigger on a real deploy, are unverified until a first deploy.
- The runner's code is `src/setup-runner.ts` with its types removed by Node's `stripTypeScriptTypes` at synthesis, which Node marks experimental and warns about; no bundler is involved.
- Rotating the server role's password interrupts some requests while tasks are replaced; nothing rotates passwords on a schedule.
- Without NAT the tasks reach AWS's APIs over the internet, with TLS; there are no VPC endpoints. VPC flow logs are not on.
- The baseline is per account, not per deployment: two deployments in one account and region can't both turn it on (GuardDuty refuses a second detector).
- A certificate from `embassy-certificate` is exported to `embassy`, so it cannot be replaced while `embassy` uses it.
- The `cdk` CLI itself may look for AWS credentials on `synth`; `scripts/check.sh` runs it with none.

## Sources

- `deploy/aws-ecs/src/` (`config.ts`, `app.ts`, `registry.ts`, `certificate.ts`, `embassy-stack.ts`, `setup-runner.ts`, `runner-code.ts`, `firewall.ts`, `monitoring.ts`, `baseline.ts`, `budget.ts`, `main.ts`), `deploy/aws-ecs/embassy.config.example.json`, `deploy/aws-ecs/tests/full.config.json`, `deploy/aws-ecs/tests/stack.test.ts`, `deploy/aws-ecs/tests/setup-runner.test.ts`, `deploy/aws-ecs/package.json`, `deploy/aws-ecs/pnpm-workspace.yaml`
- `deploy/certs/rds-global-bundle.pem` (from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`, 2026-10-20), `Dockerfile`
- `adapters/node/src/cli.ts`, `packages/runtime-node/src/setup-database.ts`, `packages/runtime-node/src/jobs-url.ts`, `packages/runtime-node/tests/one-off.test.ts`, `apps/server/src/serve.ts`, `apps/server/tests/serve.test.ts`
- `packages/storage-postgres/src/roles.ts`, `packages/storage-postgres/src/migrate.ts`, `packages/storage-postgres/src/tls.ts`, `packages/storage-postgres/tests/app-role.test.ts`, `packages/storage-postgres/tests/tls.test.ts`
- `deploy/aws-ecs/local/compose.yaml`, `deploy/aws-ecs/local/check.sh`, `scripts/check.sh`
- Envoy's AWS CDK app, `infra/aws` (network, data, security, application and deploy stacks), as the reference for the shape and the WAF rules that only count
- AWS: [ECS secrets from Secrets Manager](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html), [container dependencies](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html#container_definition_dependson), [RDS SSL/TLS certificates](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html), [rds.force_ssl](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html), [point-in-time restore](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html), [ACM DNS validation](https://docs.aws.amazon.com/acm/latest/userguide/dns-validation.html), [CDK triggers](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.triggers-readme.html), [CloudTrail log file validation](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html), [load balancer access logs](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/enable-access-logging.html), [AWS WAF managed rule groups](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-list.html); RFC 7677 (SCRAM-SHA-256)

## Related pages

- [Deploy on AWS](deploy-aws.md)
- [Deploy with Docker](deploy-docker.md)
- [Storage](storage.md)
- [Setup and admin](setup-and-admin.md)
- [Testing](testing.md)
- [Decisions](decisions.md) (D63)

## Verification history

Dated runs of this guide. Each describes only that run and its revision, not what is deployed now.

- 2026-10-20: the stacks were synthesized with CDK's CloudFormation validation passing and checked by `adapters/aws-ecs/tests/stack.test.ts`, and the image passed `local/check.sh`. Nothing was deployed to AWS.
