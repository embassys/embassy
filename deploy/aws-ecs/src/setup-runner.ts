/**
 * The Lambda function a deploy runs before the service updates (D63): it
 * starts the one-off `setup` task (`node server.mjs setup-database` as the
 * database owner), waits for it to stop and fails unless its container
 * exited with 0, which fails and rolls back the deploy.
 *
 * Self-contained, with only the AWS SDK the Lambda runtime provides, because
 * synthesis strips its types and ships this file as it is (`./runner-code.ts`).
 */
import {
  DescribeTasksCommand,
  ECSClient,
  RunTaskCommand,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';

export interface RunnerSettings {
  cluster: string;
  taskDefinition: string;
  subnets: string[];
  securityGroup: string;
  assignPublicIp: boolean;
}

export interface RunnerPorts {
  send: (command: RunTaskCommand | DescribeTasksCommand | StopTaskCommand) => Promise<unknown>;
  /** Milliseconds left before the function times out. */
  remaining: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}

/** The container that must exit with 0. */
export const SETUP_CONTAINER = 'setup';
const POLL_MS = 5_000;
/** Kept back to stop the task and report before the function times out. */
const MARGIN_MS = 30_000;

export function settingsFromEnv(env: Record<string, string | undefined>): RunnerSettings {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return {
    cluster: need('CLUSTER'),
    taskDefinition: need('TASK_DEFINITION'),
    subnets: need('SUBNETS').split(','),
    securityGroup: need('SECURITY_GROUP'),
    assignPublicIp: env.ASSIGN_PUBLIC_IP === 'ENABLED',
  };
}

interface TaskShape {
  taskArn?: string;
  lastStatus?: string;
  stoppedReason?: string;
  containers?: { name?: string; exitCode?: number; reason?: string }[];
}

export async function runSetup(settings: RunnerSettings, ports: RunnerPorts): Promise<string> {
  const { cluster } = settings;
  const started = (await ports.send(
    new RunTaskCommand({
      cluster,
      taskDefinition: settings.taskDefinition,
      launchType: 'FARGATE',
      count: 1,
      startedBy: 'embassy-deploy',
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: settings.subnets,
          securityGroups: [settings.securityGroup],
          assignPublicIp: settings.assignPublicIp ? 'ENABLED' : 'DISABLED',
        },
      },
    }),
  )) as { tasks?: TaskShape[]; failures?: { reason?: string; detail?: string }[] };
  const taskArn = started.tasks?.[0]?.taskArn;
  if (!taskArn)
    throw new Error(
      `The database setup task did not start: ${JSON.stringify(started.failures ?? [])}`,
    );
  ports.log(`Started the database setup: ${taskArn}`);

  while (ports.remaining() > MARGIN_MS) {
    await ports.sleep(POLL_MS);
    const described = (await ports.send(
      new DescribeTasksCommand({ cluster, tasks: [taskArn] }),
    )) as { tasks?: TaskShape[] };
    const task = described.tasks?.[0];
    if (task?.lastStatus !== 'STOPPED') continue;
    const setup = task.containers?.find((container) => container.name === SETUP_CONTAINER);
    if (setup?.exitCode === 0) {
      ports.log('The database setup succeeded.');
      return taskArn;
    }
    throw new Error(
      `The database setup failed (exit code ${setup?.exitCode ?? 'none'}): ${
        setup?.reason ?? task.stoppedReason ?? 'no reason given'
      }. Its log is in the server's log group, stream setup/.`,
    );
  }
  await ports.send(
    new StopTaskCommand({ cluster, task: taskArn, reason: 'The deploy stopped waiting for it' }),
  );
  throw new Error('The database setup did not finish in time; the task was stopped.');
}

const client = new ECSClient({});

export async function handler(
  _event: unknown,
  context: { getRemainingTimeInMillis: () => number },
): Promise<{ taskArn: string }> {
  const taskArn = await runSetup(settingsFromEnv(process.env), {
    send: (command) => client.send(command as RunTaskCommand),
    remaining: () => context.getRemainingTimeInMillis(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.log(message),
  });
  return { taskArn };
}
