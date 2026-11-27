/**
 * A tasks provider as an interface (D189): a connector for a tasks service
 * implements `TasksProvider` and `defineTasks` builds `read_tasks`,
 * `write_task` and `update_task` (D240) from it. The SDK keeps what every provider must do the same
 * way: releasing only tasks in the approved project and due by the date
 * asked, whatever the provider returned, a page token that repeats, and
 * reading a kept result again by ID.
 */
import type * as z from 'zod';
import { defineCapability, type Capability, type RunContext } from '../connector.ts';
import { ConnectorError } from '../errors.ts';
import {
  tasksCreateContract,
  tasksListContract,
  tasksUpdateContract,
  type taskCreateInput,
  type taskUpdateInput,
  type taskUpdateOutput,
  taskUpdatePreview,
  taskUpdateStatus,
  type taskCreateOutput,
  tasksListInput,
  type tasksListOutput,
} from '../contracts/tasks.ts';
import type { TaskRecord } from '../kinds.ts';
import { bounded } from '../util.ts';
import { earlierDay, inWindow, laterDay } from '../windows.ts';
import { PROVIDER_CONCURRENCY, repeated } from './shared.ts';

/** What a read asks: a project by name, tasks due on or before a date, and added between two days. */
export interface TasksQuery {
  /** The project's name as asked; the provider finds it, and refuses one it has not got. */
  project?: string | undefined;
  /** YYYY-MM-DD. */
  dueBy?: string | undefined;
  /** YYYY-MM-DD: added on or after it. */
  createdFrom?: string | undefined;
  /** YYYY-MM-DD: added on or before it. */
  createdTo?: string | undefined;
}

export interface TasksProvider<Settings> {
  /**
   * One page of the open tasks matching the query, and the provider's token
   * for the next page. A page may hold fewer than `pageSize`, or none, while
   * more follow.
   */
  list: (
    context: RunContext<Settings>,
    query: TasksQuery & { pageSize: number; cursor: string | undefined },
  ) => Promise<{ tasks: TaskRecord[]; next: string | null }>;
  /**
   * One task by ID, for following a kept read: null when it is gone or done.
   * Left out, a read is not kept, so it cannot be followed.
   */
  get?: (context: RunContext<Settings>, id: string) => Promise<TaskRecord | null>;
  /** Adds one task; returns it. Left out, no `write_task`. */
  create?: (
    context: RunContext<Settings>,
    task: z.infer<typeof taskCreateInput>,
  ) => Promise<TaskRecord>;
  /**
   * Changes one task, open or complete, and returns it as it now is. A task
   * the owner has not got (or deleted) is refused with a `refused` error
   * naming it. Left out, no `update_task`.
   */
  update?: (context: RunContext<Settings>, id: string, change: TaskChange) => Promise<TaskUpdated>;
  /** Where the owner opens a task, for the preview of a change. */
  link?: (id: string) => string;
}

/** What `update_task` changes: each field left out stays as it is. */
export type TaskChange = Omit<z.infer<typeof taskUpdateInput>, 'task_id'>;

/** A changed task, and whether it is now complete. */
export interface TaskUpdated {
  task: TaskRecord;
  completed: boolean;
}

/** Whether a task is in the asked project and due by the asked date. */
export function matches(task: TaskRecord, query: TasksQuery): boolean {
  if (query.project !== undefined) {
    const asked = query.project.trim().toLowerCase();
    if (task.project === null || task.project.trim().toLowerCase() !== asked) return false;
  }
  if (query.dueBy !== undefined && (task.due === null || task.due.slice(0, 10) > query.dueBy))
    return false;
  if (
    (query.createdFrom !== undefined || query.createdTo !== undefined) &&
    !inWindow(task.created_at, { from: query.createdFrom ?? null, to: query.createdTo ?? null })
  )
    return false;
  return true;
}

/**
 * What a read asks, its days kept to the owner's window (D249) when it has
 * one; null when nothing can be inside both.
 */
function queryOf(
  input: z.infer<typeof tasksListInput>,
  window?: RunContext<unknown>['window'],
): TasksQuery | null {
  const from = laterDay(input.created_from, window?.from);
  const to = earlierDay(input.created_to, window?.to);
  if (from && to && from > to) return null;
  return {
    project: input.project,
    dueBy: input.due_by,
    ...(from ? { createdFrom: from } : {}),
    ...(to ? { createdTo: to } : {}),
  };
}

/**
 * `read_tasks`, `write_task` when the provider adds tasks and `update_task`
 * when it changes them, for one tasks service.
 */
export function defineTasks<Settings>(
  provider: TasksProvider<Settings>,
): Capability<Settings, z.ZodObject, z.ZodObject>[] {
  const { get, create } = provider;

  const read = defineCapability<Settings, typeof tasksListInput, typeof tasksListOutput>({
    ...tasksListContract,

    async run(context, input) {
      const query = queryOf(input, context.window);
      if (!query) return { tasks: [], next_cursor: null };
      const page = await provider.list(context, {
        ...query,
        pageSize: input.page_size,
        cursor: input.cursor,
      });
      repeated(page.next, input.cursor);
      // Released only when it matches what was approved, whatever the provider returned.
      return { tasks: page.tasks.filter((task) => matches(task, query)), next_cursor: page.next };
    },

    // Kept (D37): each listed task read again by its ID. A task done, moved or
    // deleted since is left out or differs, so the core refuses the follow.
    ...(get && {
      keep: {
        async recall(context, raw, { ids }) {
          const query = queryOf(tasksListInput.parse(raw));
          if (!query) return { tasks: [], next_cursor: null };
          const tasks = await bounded(ids, PROVIDER_CONCURRENCY, async (id) => {
            const task = await get(context, id);
            return task?.id === id && matches(task, query) ? task : null;
          });
          return { tasks: tasks.filter((task) => task !== null), next_cursor: null };
        },
      },
    }),
  });
  const capabilities: Capability<Settings, z.ZodObject, z.ZodObject>[] = [read];
  if (create)
    capabilities.push(
      defineCapability<Settings, typeof taskCreateInput, typeof taskCreateOutput>({
        ...tasksCreateContract,
        async run(context, input) {
          const task = await create(context, input);
          return { status: 'created' as const, task_id: task.id, task };
        },
      }),
    );
  const { update, link } = provider;
  if (update)
    capabilities.push(
      defineCapability<Settings, typeof taskUpdateInput, typeof taskUpdateOutput>({
        ...tasksUpdateContract,
        approval: { ...tasksUpdateContract.approval, preview: taskUpdatePreview(link) },
        async run(context, input) {
          const { task_id: id, ...change } = input;
          const done = await update(context, id, change);
          if (done.task.id !== id)
            throw new ConnectorError('upstream_error', 'the provider changed another task');
          return {
            status: taskUpdateStatus(input),
            task_id: id,
            completed: done.completed,
            task: done.task,
          };
        },
      }),
    );
  return capabilities;
}
