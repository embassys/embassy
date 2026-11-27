/**
 * The deployment's settings, from a JSON file (`embassy.config.json` next to
 * `cdk.json` unless `-c config=<file>` names another). Only names and sizes:
 * no secret is ever in this file, the templates or a task's environment.
 * `embassy.config.example.json` lists every field; see docs/deploy-aws-ecs.md.
 */
import { readFileSync } from 'node:fs';
import * as z from 'zod';

const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The retention periods CloudWatch Logs accepts. */
export const LOG_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
] as const;
const logDays = z
  .number()
  .int()
  .refine((days) => (LOG_DAYS as readonly number[]).includes(days), {
    message: `must be one of ${LOG_DAYS.join(', ')}`,
  });
const logDaysOrOff = z
  .number()
  .int()
  .refine((days) => days === 0 || (LOG_DAYS as readonly number[]).includes(days), {
    message: `must be 0 (off) or one of ${LOG_DAYS.join(', ')}`,
  });

/** Settings the stacks give the container themselves, which `environment` may not set. */
const RESERVED = /^(EMBASSY_|DATABASE_|POSTGRES_|PG|NETLIFY_DB_|PORT$|NODE_)/;

/** The headless settings that are secrets: only ever from Secrets Manager (docs/headless.md). */
export const HEADLESS_SECRETS = [
  'EMBASSY_OIDC_CLIENT_SECRET',
  'EMBASSY_GOOGLE_CLIENT_SECRET',
  'EMBASSY_RESEND_API_KEY',
  'EMBASSY_CENTRAL_API_KEY',
] as const;
/** Variables the stacks set themselves, which headless settings may not. */
const HEADLESS_RESERVED = new Set([
  'EMBASSY_SECRET',
  'EMBASSY_SECRET_PREVIOUS',
  'EMBASSY_APP_ROLE',
  'EMBASSY_APP_ROLE_PASSWORD',
  'EMBASSY_JOBS_URL',
  'EMBASSY_HEADLESS',
]);
const SECRET_ARN =
  /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/;

export const configSchema = z
  .object({
    /** Names the stacks and their resources: lowercase letters, digits and dashes. */
    name: z.string().regex(NAME).default('embassy'),
    /** The account to deploy to; leave it out to deploy to the account of the credentials used. */
    account: z
      .string()
      .regex(/^\d{12}$/)
      .optional(),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
    /** Two or three zones of the region, named so synthesis never asks AWS. */
    availabilityZones: z.array(z.string()).min(2).max(3),
    /** The server's address, without https://. */
    domain: z.string().regex(DOMAIN),
    /**
     * An issued ACM certificate for `domain` in `region`. Without it the
     * `<name>-certificate` stack requests one, validated by DNS.
     */
    certificateArn: z
      .string()
      .regex(/^arn:aws[a-z-]*:acm:[a-z0-9-]+:\d{12}:certificate\/[0-9a-f-]+$/)
      .optional(),
    /**
     * When the domain's DNS is in Route 53: the certificate is validated and
     * the address record created there. Otherwise both are added by hand.
     */
    hostedZone: z.object({ id: z.string().min(1), name: z.string().regex(DOMAIN) }).optional(),
    /** The tag of the image in the `<name>` ECR repository to run (tags are immutable). */
    imageTag: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/),
    /** Embassys central; only development changes it. */
    centralUrl: z.url().optional(),
    /**
     * While rotating EMBASSY_SECRET: the server also gets the secret's
     * `previous` value as EMBASSY_SECRET_PREVIOUS (docs/deploy-aws-ecs.md).
     */
    secretRotation: z.boolean().default(false),
    /** More plain settings for the server; never a secret. */
    environment: z
      .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string())
      .default({})
      .refine((env) => Object.keys(env).every((key) => !RESERVED.test(key)), {
        message: 'may not set EMBASSY_*, DATABASE_*, POSTGRES_*, PG*, PORT or NODE_* variables',
      }),
    /**
     * Runs the server headless (D66): every setting from its environment, no
     * setup page. `environment` holds the plain EMBASSY_* settings
     * (EMBASSY_PUBLIC_URL is https://domain unless set); `secrets` names a
     * Secrets Manager secret, and its JSON key when it holds several, for each
     * secret one.
     */
    headless: z
      .object({
        environment: z
          .record(z.string().regex(/^EMBASSY_[A-Z0-9_]+$/), z.string())
          .default({})
          .refine(
            (env) =>
              Object.keys(env).every(
                (key) =>
                  !HEADLESS_RESERVED.has(key) &&
                  !(HEADLESS_SECRETS as readonly string[]).includes(key),
              ),
            {
              message: `may not set ${[...HEADLESS_RESERVED].join(', ')} or a secret (${HEADLESS_SECRETS.join(', ')}); give secrets under secrets`,
            },
          ),
        secrets: z
          .partialRecord(
            z.enum(HEADLESS_SECRETS),
            z.object({ arn: z.string().regex(SECRET_ARN), field: z.string().min(1).optional() }),
          )
          .default({}),
      })
      .optional(),
    network: z
      .object({
        cidr: z.string().default('10.40.0.0/16'),
        /**
         * 0: the tasks run in the public subnets with public addresses and a
         * security group that admits only the load balancer. 1 or more: they
         * run in private subnets behind that many NAT gateways.
         */
        natGateways: z.number().int().min(0).max(3).default(0),
      })
      .prefault({}),
    task: z
      .object({
        cpu: z
          .union([z.literal(256), z.literal(512), z.literal(1024), z.literal(2048)])
          .default(512),
        memoryMiB: z.number().int().min(512).max(16384).default(1024),
        /** Tasks always running; two keep the server up while one is replaced or a zone fails. */
        desiredCount: z.number().int().min(1).max(10).default(2),
        /** Above desiredCount, the service adds tasks when CPU stays above 60%. */
        maxCount: z.number().int().min(1).max(20).default(4),
      })
      .prefault({}),
    database: z
      .object({
        instanceType: z.string().default('t4g.small'),
        /** Major version; RDS applies minor versions in the maintenance window. */
        postgresVersion: z.enum(['16', '17']).default('17'),
        allocatedStorageGiB: z.number().int().min(20).default(20),
        maxAllocatedStorageGiB: z.number().int().min(20).default(100),
        multiAz: z.boolean().default(false),
        backupRetentionDays: z.number().int().min(1).max(35).default(14),
        /** Refuses deleting the database and the load balancer until turned off. */
        deletionProtection: z.boolean().default(true),
      })
      .prefault({}),
    firewall: z
      .object({
        /** Requests one address may make in 5 minutes before it is blocked for a while. */
        requestsPer5Minutes: z.number().int().min(100).default(1500),
        /** Log every request the firewall sees (with addresses) for this many days; 0: off. */
        logDays: logDaysOrOff.default(0),
      })
      .prefault({}),
    /**
     * The load balancer's access logs, kept this many days in an encrypted S3
     * bucket; 0: off. They are personal data (visitors' addresses and the
     * pages they asked for); 14 is enough to look into an incident.
     */
    accessLogDays: z.number().int().min(0).max(90).default(0),
    /** The server's logs. */
    logRetentionDays: logDays.default(30),
    /** Who the alarms email; they confirm the subscription. Without it, alarms only go to the topic. */
    alarmEmail: z.email().optional(),
    /** A daily AWS Backup of the database, kept this many days, in addition to RDS's own. */
    backup: z.object({ retentionDays: z.number().int().min(7).max(3650) }).optional(),
    /**
     * The account's security and spend baseline (`<name>-baseline`): CloudTrail,
     * GuardDuty, IAM Access Analyzer and a monthly budget. Off without it;
     * one per account and region.
     */
    baseline: z
      .object({
        monthlyBudgetUsd: z.number().positive(),
        /** Who the budget emails; alarmEmail without it. */
        budgetEmail: z.email().optional(),
        /** Days CloudTrail's log files are kept. */
        trailDays: z.number().int().min(90).default(365),
      })
      .optional(),
    /** A role GitHub Actions may deploy with, from one repository's jobs. */
    github: z
      .object({
        /** owner/name */
        repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
        /** The GitHub environment the jobs run in; without it, only the main branch. */
        environment: z.string().min(1).optional(),
        /** The account's GitHub OIDC provider when it already has one; else one is created. */
        oidcProviderArn: z.string().startsWith('arn:').optional(),
      })
      .optional(),
  })
  .strict()
  .superRefine((config, context) => {
    if (config.baseline && !config.baseline.budgetEmail && !config.alarmEmail)
      context.addIssue({
        code: 'custom',
        path: ['baseline', 'budgetEmail'],
        message: 'is needed when alarmEmail is not set',
      });
    if (config.task.maxCount < config.task.desiredCount)
      context.addIssue({
        code: 'custom',
        path: ['task', 'maxCount'],
        message: 'must be at least desiredCount',
      });
    if (config.database.maxAllocatedStorageGiB < config.database.allocatedStorageGiB)
      context.addIssue({
        code: 'custom',
        path: ['database', 'maxAllocatedStorageGiB'],
        message: 'must be at least allocatedStorageGiB',
      });
    for (const zone of config.availabilityZones)
      if (!zone.startsWith(config.region))
        context.addIssue({
          code: 'custom',
          path: ['availabilityZones'],
          message: `${zone} is not in ${config.region}`,
        });
    if (
      config.hostedZone &&
      config.domain !== config.hostedZone.name &&
      !config.domain.endsWith(`.${config.hostedZone.name}`)
    )
      context.addIssue({
        code: 'custom',
        path: ['hostedZone', 'name'],
        message: `${config.domain} is not in ${config.hostedZone.name}`,
      });
  });

export type EmbassyConfig = z.output<typeof configSchema>;

/** Validates settings; the error lists every problem at once. */
export function parseConfig(input: unknown, source = 'the configuration'): EmbassyConfig {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(file)'}: ${issue.message}`,
    );
    throw new Error(`Invalid ${source}:\n- ${problems.join('\n- ')}`);
  }
  return parsed.data;
}

export function loadConfig(path: string): EmbassyConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(
      `No configuration at ${path}: copy embassy.config.example.json to embassy.config.json and fill it in, or pass -c config=<file>.`,
    );
  }
  return parseConfig(JSON.parse(text), path);
}
