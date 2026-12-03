/**
 * What a server reads from its environment: the one deploy secret, and
 * nothing a self-hoster has to choose. Everything else (the public URL, who
 * may sign in, Google, email, federation) is set in the app and kept in the
 * database; see `./settings.ts`. A headless deployment sets all of it from the
 * environment instead (`EMBASSY_HEADLESS`, `./headless.ts`, D66). Every
 * adapter passes its environment through `embassyOptionsFromEnv`.
 */
import type { AnyConnectorPlugin, ConnectorPlugin } from '@embassys/connector-sdk';
import { secretProblem } from '@embassys/core';
import * as z from 'zod';
import { EMBASSYS_CENTRAL_NAME, EMBASSYS_CENTRAL_URL } from './clients.ts';
import { ConnectorPlugins, defaultConnectors } from './connectors.ts';
import type { EmbassyOptions } from './embassy.ts';
import { readDeployment } from './headless.ts';
import { StartProblem } from './start-problem.ts';

const optionalText = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

const envSchema = z
  .object({
    /** The deploy secret: wraps the data key, and is the setup code. */
    EMBASSY_SECRET: z.string().optional(),
    /** The deploy secret before a rotation; delete it once the admin page says so. */
    EMBASSY_SECRET_PREVIOUS: optionalText,
    /** Embassys central, for federation and email. Only development changes it. */
    CENTRAL_URL: z.url().optional(),
    /** Apple's push key for the phone apps (D143): the team, the key's ID and the `.p8` key. */
    EMBASSY_APNS_TEAM_ID: optionalText,
    EMBASSY_APNS_KEY_ID: optionalText,
    EMBASSY_APNS_PRIVATE_KEY: optionalText,
    /** Google's: a Firebase service account's project, address and private key (D143). */
    EMBASSY_FCM_PROJECT_ID: optionalText,
    EMBASSY_FCM_CLIENT_EMAIL: optionalText,
    EMBASSY_FCM_PRIVATE_KEY: optionalText,
    /** What a scheduler sends to `/jobs/run`; left out, anyone may call it (D30). */
    EMBASSY_JOBS_TOKEN: optionalText.pipe(z.string().min(32).optional()),
    /** The page that starts this deployment's update, for the admin page's Update now button (D179). */
    EMBASSY_UPDATE_URL: optionalText.pipe(z.url({ protocol: /^https$/ }).optional()),
    /** What to do on that page, one sentence. */
    EMBASSY_UPDATE_STEPS: optionalText,
    /** TypeSafe's API key, for Auto's judge, Jev (D264); without it Auto approves only low-risk reads. */
    EMBASSY_JEV_API_KEY: optionalText,
    /** Another System One endpoint, such as a proxy; TypeSafe's own when left out. */
    EMBASSY_JEV_URL: optionalText.pipe(z.url({ protocol: /^https?$/ }).optional()),
    /** Another Jev model or alias; `jev-latest` when left out. */
    EMBASSY_JEV_MODEL: optionalText,
  })
  .superRefine((env, context) => {
    const problem = secretProblem(env.EMBASSY_SECRET);
    if (problem) context.addIssue({ code: 'custom', path: ['EMBASSY_SECRET'], message: problem });
    if (env.EMBASSY_SECRET_PREVIOUS && env.EMBASSY_SECRET_PREVIOUS === env.EMBASSY_SECRET)
      context.addIssue({
        code: 'custom',
        path: ['EMBASSY_SECRET_PREVIOUS'],
        message: 'must be the old secret, not the same as EMBASSY_SECRET',
      });
    // Each provider's variables come together or not at all.
    for (const group of PUSH_VARIABLES) {
      const set = group.filter((name) => env[name]);
      if (set.length && set.length < group.length)
        for (const name of group.filter((name) => !env[name]))
          context.addIssue({
            code: 'custom',
            path: [name],
            message: `must be set with ${set.join(', ')}`,
          });
    }
  });

/** What the admin page says beside Update now when `EMBASSY_UPDATE_STEPS` is not set. */
const DEFAULT_UPDATE_STEPS =
  'Start the update on that page; your server runs the new release once it is deployed.';

const PUSH_VARIABLES = [
  ['EMBASSY_APNS_TEAM_ID', 'EMBASSY_APNS_KEY_ID', 'EMBASSY_APNS_PRIVATE_KEY'],
  ['EMBASSY_FCM_PROJECT_ID', 'EMBASSY_FCM_CLIENT_EMAIL', 'EMBASSY_FCM_PRIVATE_KEY'],
] as const;

/** What `embassyOptionsFromEnv` reads, for spreading into `createEmbassy`'s options. */
export type EnvOptions = Pick<
  EmbassyOptions,
  'secret' | 'previousSecret' | 'settings' | 'clients' | 'push' | 'jobsToken' | 'update' | 'jev'
>;

/**
 * The options the environment gives: `EMBASSY_SECRET` and
 * `EMBASSY_SECRET_PREVIOUS`, the push credentials (`EMBASSY_APNS_*`,
 * `EMBASSY_FCM_*`, D143), the Update now page (`EMBASSY_UPDATE_URL`,
 * `EMBASSY_UPDATE_STEPS`, D179), with `EMBASSY_HEADLESS=1` every setting
 * (`settingsFromEnv`), and in development another central (`CENTRAL_URL`,
 * as `clients.central`; a `clients` given after the spread replaces it).
 * Throws a `StartProblem` listing every problem at once, naming each
 * variable, never its value. `connectors` is the list `createEmbassy` is
 * given, whose variables a headless server reads (D109).
 */
export function embassyOptionsFromEnv(
  env: Record<string, unknown>,
  options: { connectors?: readonly (AnyConnectorPlugin | ConnectorPlugin)[] | undefined } = {},
): EnvOptions {
  const parsed = envSchema.safeParse(env);
  const { settings, problems } = readDeployment(
    env,
    new ConnectorPlugins(options.connectors ?? defaultConnectors()),
  );
  if (!parsed.success)
    problems.unshift(
      ...parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`),
    );
  if (!parsed.success || problems.length)
    throw new StartProblem(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  const value = parsed.data;
  return {
    secret: value.EMBASSY_SECRET!,
    ...(value.EMBASSY_SECRET_PREVIOUS ? { previousSecret: value.EMBASSY_SECRET_PREVIOUS } : {}),
    ...(settings ? { settings } : {}),
    ...(value.EMBASSY_JOBS_TOKEN ? { jobsToken: value.EMBASSY_JOBS_TOKEN } : {}),
    ...(value.EMBASSY_JEV_API_KEY
      ? {
          jev: {
            apiKey: value.EMBASSY_JEV_API_KEY,
            ...(value.EMBASSY_JEV_URL ? { url: value.EMBASSY_JEV_URL } : {}),
            ...(value.EMBASSY_JEV_MODEL ? { model: value.EMBASSY_JEV_MODEL } : {}),
          },
        }
      : {}),
    ...(value.EMBASSY_UPDATE_URL
      ? {
          update: {
            url: value.EMBASSY_UPDATE_URL,
            steps: value.EMBASSY_UPDATE_STEPS ?? DEFAULT_UPDATE_STEPS,
          },
        }
      : {}),
    ...(value.EMBASSY_APNS_PRIVATE_KEY || value.EMBASSY_FCM_PRIVATE_KEY
      ? {
          push: {
            ...(value.EMBASSY_APNS_PRIVATE_KEY
              ? {
                  apns: {
                    teamId: value.EMBASSY_APNS_TEAM_ID!,
                    keyId: value.EMBASSY_APNS_KEY_ID!,
                    privateKey: value.EMBASSY_APNS_PRIVATE_KEY,
                  },
                }
              : {}),
            ...(value.EMBASSY_FCM_PRIVATE_KEY
              ? {
                  fcm: {
                    projectId: value.EMBASSY_FCM_PROJECT_ID!,
                    clientEmail: value.EMBASSY_FCM_CLIENT_EMAIL!,
                    privateKey: value.EMBASSY_FCM_PRIVATE_KEY,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(value.CENTRAL_URL && value.CENTRAL_URL !== EMBASSYS_CENTRAL_URL
      ? { clients: { central: { url: value.CENTRAL_URL, name: EMBASSYS_CENTRAL_NAME } } }
      : {}),
  };
}
