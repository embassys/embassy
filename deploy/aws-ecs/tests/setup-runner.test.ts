/**
 * The deploy's setup runner (`src/setup-runner.ts`): it starts the setup task,
 * waits for it, and fails the deploy unless the setup container exited with 0.
 * Also checks that the code synthesis ships is the same file without types.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DescribeTasksCommand, RunTaskCommand, StopTaskCommand } from '@aws-sdk/client-ecs';
import { expect, test } from 'vite-plus/test';
import { setupRunnerCode } from '../src/runner-code.ts';
import { runSetup, settingsFromEnv, type RunnerPorts } from '../src/setup-runner.ts';

const settings = settingsFromEnv({
  CLUSTER: 'embassy',
  TASK_DEFINITION: 'arn:aws:ecs:eu-north-1:123456789012:task-definition/embassy-setup:3',
  SUBNETS: 'subnet-a,subnet-b',
  SECURITY_GROUP: 'sg-setup',
  ASSIGN_PUBLIC_IP: 'ENABLED',
});

function ports(states: unknown[], remaining = 600_000) {
  const sent: unknown[] = [];
  const logs: string[] = [];
  let left = remaining;
  const fake: RunnerPorts = {
    send: async (command) => {
      sent.push(command);
      if (command instanceof RunTaskCommand) return { tasks: [{ taskArn: 'arn:task/1' }] };
      if (command instanceof DescribeTasksCommand) return { tasks: [states.shift()] };
      return {};
    },
    remaining: () => left,
    sleep: async (ms) => {
      left -= ms;
    },
    log: (message) => logs.push(message),
  };
  return { fake, sent, logs };
}

const stopped = (exitCode: number | undefined, reason?: string) => ({
  lastStatus: 'STOPPED',
  stoppedReason: 'Essential container in task exited',
  containers: [{ name: 'setup', exitCode, ...(reason ? { reason } : {}) }],
});

test('starts the setup task in the configured network and succeeds when it exits with 0', async () => {
  const { fake, sent } = ports([
    { lastStatus: 'PROVISIONING' },
    { lastStatus: 'RUNNING' },
    stopped(0),
  ]);
  expect(await runSetup(settings, fake)).toBe('arn:task/1');
  const run = sent[0] as RunTaskCommand;
  expect(run.input).toMatchObject({
    cluster: 'embassy',
    taskDefinition: settings.taskDefinition,
    launchType: 'FARGATE',
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets: ['subnet-a', 'subnet-b'],
        securityGroups: ['sg-setup'],
        assignPublicIp: 'ENABLED',
      },
    },
  });
  expect(sent.filter((c) => c instanceof DescribeTasksCommand)).toHaveLength(3);
});

test('a setup that exits otherwise fails the deploy with the reason', async () => {
  await expect(runSetup(settings, ports([stopped(1)]).fake)).rejects.toThrow(
    'The database setup failed (exit code 1)',
  );
  await expect(
    runSetup(settings, ports([stopped(undefined, 'CannotPullContainerError')]).fake),
  ).rejects.toThrow('CannotPullContainerError');
});

test('a task that does not start, or does not finish in time, fails the deploy', async () => {
  const { fake } = ports([]);
  fake.send = async () => ({ tasks: [], failures: [{ reason: 'RESOURCE:ENI' }] });
  await expect(runSetup(settings, fake)).rejects.toThrow('RESOURCE:ENI');

  const slow = ports(Array(100).fill({ lastStatus: 'RUNNING' }), 60_000);
  await expect(runSetup(settings, slow.fake)).rejects.toThrow('did not finish in time');
  expect(slow.sent.at(-1)).toBeInstanceOf(StopTaskCommand);
});

test('missing settings are named', () => {
  expect(() => settingsFromEnv({ CLUSTER: 'embassy' })).toThrow('TASK_DEFINITION is not set');
});

test('the code shipped to Lambda is this file without its types', () => {
  const code = readFileSync(join(setupRunnerCode(), 'index.mjs'), 'utf8');
  expect(code).toContain("from '@aws-sdk/client-ecs'");
  expect(code).toContain('export async function handler(');
  expect(code).not.toMatch(/export interface|: RunnerSettings/);
});
