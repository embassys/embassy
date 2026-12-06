/**
 * Runs the Todoist connector's own code against a real test account, no
 * server needed: refreshes its token inside the configured token store lock
 * (persisting any rotated refresh token, `token-store.ts`), then lists tasks,
 * one project's, those due by a date, follows one by ID and, with `--write`,
 * adds a task to the inbox, changes it, completes it, reopens it and completes
 * it again. Prints counts and field names only, never what the tasks say.
 *
 *   LIVE_TODOIST_CLIENT_ID=… LIVE_TODOIST_CLIENT_SECRET=… LIVE_TODOIST_TOKEN_FILE=… \
 *     pnpm --filter @embassys/live todoist-check [--write]
 */
import { ConnectorError, type Capability } from '@embassys/connector-sdk';
import { testContext } from '@embassys/connector-sdk/testing';
import { projects, todoist, type TodoistSettings } from '@embassys/connector-todoist';
import { formatParityReport } from '@embassys/mock-provider';
import { readEnv } from './env.ts';
import { verifyTodoistMockParity } from './parity.ts';
import { createTodoistTokenStore, refreshAndPersistTodoist } from './token-store.ts';

const env = readEnv();
if (!env.todoist) {
  console.error(
    'Set LIVE_TODOIST_CLIENT_ID, LIVE_TODOIST_CLIENT_SECRET and a token store ' +
      '(LIVE_TODOIST_TOKEN_FILE, LIVE_TODOIST_1PASSWORD_ITEM, LIVE_TODOIST_KEYCHAIN, or LIVE_TODOIST_REFRESH_TOKEN) first; ' +
      'pnpm --filter @embassys/live todoist-login gets the token.',
  );
  process.exit(1);
}
const settings: TodoistSettings = {
  clientId: env.todoist.clientId,
  clientSecret: env.todoist.clientSecret,
};
const write = process.argv.includes('--write');

const store = createTodoistTokenStore(env.todoist.tokenStore, {
  log: (line) => console.log(line),
});
const tokens = await refreshAndPersistTodoist(settings, store, fetch);
if (!tokens.rotated) console.log('Todoist sent no new refresh token.');
const account = await todoist.auth.identify({ accessToken: tokens.accessToken }, fetch);
console.log(`Signed in as ${account.label} (token store: ${store.backend}).`);

const context = testContext({
  settings,
  fetch,
  connector: todoist,
  account,
  accessToken: tokens.accessToken,
});

function capability(id: string): Capability<TodoistSettings> {
  return todoist.capabilities.find((c) => c.id === id) as Capability<TodoistSettings>;
}

async function step(name: string, run: () => Promise<string>): Promise<boolean> {
  try {
    console.log(`ok    ${name}: ${await run()}`);
    return true;
  } catch (error) {
    const reason = error instanceof ConnectorError ? `${error.reason} ${error.detail ?? ''}` : '';
    console.log(`FAIL  ${name}: ${reason || String(error)}`);
    return false;
  }
}

const call = (id: string, input: unknown) => {
  const one = capability(id);
  return one.run(context, one.input.parse(input)) as Promise<Record<string, unknown>>;
};
const results: boolean[] = [];
let first: string | undefined;

results.push(
  await step('read_tasks, every project', async () => {
    const out = await call('tasks.list', { page_size: 20 });
    const tasks = out.tasks as Record<string, unknown>[];
    first = tasks[0]?.id as string | undefined;
    return `${tasks.length} tasks; fields ${Object.keys(tasks[0] ?? {}).join(',') || '-'}; next page ${out.next_cursor ? 'yes' : 'no'}`;
  }),
);
const names = [...(await projects(context)).values()];
results.push(
  await step('read_tasks, one project', async () => {
    const out = await call('tasks.list', { project: names[0] });
    return `${(out.tasks as unknown[]).length} tasks in the first of ${names.length} projects`;
  }),
);
results.push(
  await step('read_tasks, due within a week', async () => {
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const out = await call('tasks.list', { due_by: week });
    return `${(out.tasks as unknown[]).length} tasks; next page ${out.next_cursor ? 'yes' : 'no'}`;
  }),
);
if (first)
  results.push(
    await step('a kept read, followed by ID', async () => {
      const out = (await capability('tasks.list').keep!.recall(
        context,
        {},
        {
          ids: [first!],
          full: [],
        },
      )) as { tasks: unknown[] };
      return `${out.tasks.length} of 1 read again`;
    }),
  );
let added: string | undefined;
if (write)
  results.push(
    await step('write_task, to the inbox', async () => {
      const out = await call('tasks.create', {
        title: 'Embassy live check',
        due: 'tomorrow',
        priority: 4,
      });
      added = String(out.task_id);
      return `added ${added}`;
    }),
  );
if (added) {
  const update = (name: string, input: Record<string, unknown>, expected: boolean) =>
    step(name, async () => {
      const out = await call('tasks.update', { task_id: added, ...input });
      const task = out.task as Record<string, unknown>;
      if (out.completed !== expected) throw new Error(`completed is ${String(out.completed)}`);
      return `${String(out.status)}; due ${task.due === null ? 'none' : 'set'}; priority ${String(task.priority)}`;
    });
  results.push(
    await update(
      'update_task, title, priority and no due date',
      { title: 'Embassy live check (changed)', priority: 3, clear_due: true },
      false,
    ),
  );
  results.push(await update('update_task, complete', { completed: true }, true));
  results.push(await update('update_task, reopen', { completed: false }, false));
  results.push(await update('update_task, complete again', { completed: true }, true));
  console.log(`The completed task ${added} stays in Todoist; delete it there.`);
}
results.push(
  await step('mock parity (@embassys/mock-todoist)', async () => {
    const report = await verifyTodoistMockParity({ settings, accessToken: tokens.accessToken });
    if (!report.passed) throw new Error(formatParityReport(report));
    return `${report.endpoints.length} endpoints matched`;
  }),
);
console.log(first ? '' : '\nNo open task: add one in Todoist and run again.');
process.exitCode = results.every(Boolean) ? 0 : 1;
