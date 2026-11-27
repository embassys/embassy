/**
 * Todoist tasks over the Todoist API v1 as a `TasksProvider`: `tasks` lists
 * a project's or every open task, `tasks/filter` those due by a date,
 * `tasks/{id}` reads one again, `POST tasks` adds one, and `POST tasks/{id}`
 * with its `move`, `close` and `reopen` change one (D240). The tools are
 * built by `defineTasks` in `@embassys/connector-sdk`.
 */
import {
  ConnectorError,
  type RunContext,
  type TaskChange,
  type TaskRecord,
  type TasksProvider,
} from '@embassys/connector-sdk';
import * as z from 'zod';
import { API, APP, projectId, projects, segmentId } from './api.ts';
import type { TodoistSettings } from './settings.ts';

type Context = RunContext<TodoistSettings>;

const due = z.object({
  date: z.string(),
  string: z.string().nullish(),
  datetime: z.string().nullish(),
});
const todoistTask = z.object({
  id: z.string(),
  content: z.string(),
  description: z.string().nullish(),
  project_id: z.string().nullish(),
  due: due.nullish(),
  priority: z.int().min(1).max(4).catch(1),
  labels: z.array(z.string()).default([]),
  checked: z.boolean().default(false),
  is_deleted: z.boolean().default(false),
  added_at: z.string().nullish(),
});
type TodoistTask = z.infer<typeof todoistTask>;
const tasksPage = z.object({
  results: z.array(todoistTask).default([]),
  next_cursor: z.string().nullish(),
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The day after `date` (YYYY-MM-DD), for Todoist's `due before:`, which leaves the day out. */
export function dayAfter(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/** The day before `date` (YYYY-MM-DD), for Todoist's `created after:`, which leaves the day out. */
export function dayBefore(date: string): string {
  const previous = new Date(`${date}T00:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

/**
 * Todoist's filter for a read across every project: due by a date, and
 * added between two days (D249), each day included.
 */
export function taskFilter(query: {
  dueBy?: string | undefined;
  createdFrom?: string | undefined;
  createdTo?: string | undefined;
}): string {
  return [
    ...(query.dueBy !== undefined ? [`due before: ${dayAfter(query.dueBy)}`] : []),
    ...(query.createdFrom !== undefined ? [`created after: ${dayBefore(query.createdFrom)}`] : []),
    ...(query.createdTo !== undefined ? [`created before: ${dayAfter(query.createdTo)}`] : []),
  ].join(' & ');
}

/** A task in the contract's record. Todoist's priority 4 is its P1, the most urgent. */
export function toTask(item: TodoistTask, names: Map<string, string>): TaskRecord {
  const description = item.description?.trim();
  return {
    id: item.id,
    title: item.content,
    description: description || null,
    project: item.project_id ? (names.get(item.project_id) ?? null) : null,
    due: item.due ? (item.due.datetime ?? item.due.date) : null,
    due_text: item.due?.string || null,
    priority: 5 - item.priority,
    labels: item.labels,
    url: `${APP}/task/${encodeURIComponent(item.id)}`,
    created_at: item.added_at ?? null,
  };
}

/** The refusal for a task the owner has not got, or deleted. */
function taskNotFound(id: string): ConnectorError {
  return new ConnectorError('refused', {
    code: 'todoist.task_not_found',
    message: `The owner has no Todoist task with the id ${id}.`,
  });
}

/** A due date as Todoist's create and update take it: a date, or words in English. */
function dueFields(due: string): Record<string, string> {
  return DATE.test(due) ? { due_date: due } : { due_string: due, due_lang: 'en' };
}

/** The fields of `POST tasks/{id}` a change sets; moving and completing have their own calls. */
function updateFields(change: TaskChange): Record<string, unknown> {
  return {
    ...(change.title !== undefined ? { content: change.title } : {}),
    ...(change.description !== undefined ? { description: change.description } : {}),
    ...(change.due !== undefined ? dueFields(change.due) : {}),
    // Todoist's words for no due date.
    ...(change.clear_due === true ? { due_string: 'no date' } : {}),
    ...(change.priority !== undefined ? { priority: 5 - change.priority } : {}),
    ...(change.labels !== undefined ? { labels: change.labels } : {}),
  };
}

/** Soonest due first, undated last, as `read_tasks` lists them. */
function byDue(a: TaskRecord, b: TaskRecord): number {
  return (a.due ?? '9999-12-31').localeCompare(b.due ?? '9999-12-31');
}

/**
 * A cursor names the call it came from, so a page token of the project
 * list is never given to the filter: `t:` for `tasks`, `f:` for `tasks/filter`.
 */
function pageCursor(mode: 't' | 'f', cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (cursor.startsWith(`${mode}:`) && cursor.length > 2) return cursor.slice(2);
  throw new ConnectorError('invalid_input', 'cursor_invalid');
}

export const todoistTasks: TasksProvider<TodoistSettings> = {
  async list(context: Context, query) {
    const names = await projects(context);
    const project =
      query.project === undefined ? undefined : await projectId(context, query.project);
    // Due by a date or added between two days across every project:
    // Todoist's filter. In one project, its tasks, which the SDK keeps to
    // the dates.
    const filtered = taskFilter(query);
    const filter = filtered !== '' && project === undefined;
    const mode = filter ? 'f' : 't';
    const page = await context.http.json(filter ? `${API}/tasks/filter` : `${API}/tasks`, {
      query: {
        limit: query.pageSize,
        cursor: pageCursor(mode, query.cursor),
        ...(filter ? { query: filtered, lang: 'en' } : {}),
        ...(project !== undefined ? { project_id: project } : {}),
      },
      schema: tasksPage,
      what: 'tasks',
    });
    const tasks = page.results
      .filter((item) => !item.checked && !item.is_deleted)
      .map((item) => toTask(item, names))
      .sort(byDue);
    return { tasks, next: page.next_cursor ? `${mode}:${page.next_cursor}` : null };
  },

  async get(context: Context, id) {
    if (!segmentId(id)) return null;
    const item = await context.http.json(`${API}/tasks/${encodeURIComponent(id)}`, {
      schema: todoistTask,
      gone: 'null',
      what: 'task',
    });
    if (!item || item.checked || item.is_deleted) return null;
    return toTask(item, await projects(context));
  },

  async create(context: Context, task) {
    const project = task.project === undefined ? undefined : await projectId(context, task.project);
    const item = await context.http.json(`${API}/tasks`, {
      method: 'POST',
      // Todoist's guard against adding the same task twice (D244).
      ...(context.operationId ? { headers: { 'x-request-id': context.operationId } } : {}),
      json: {
        content: task.title,
        ...(task.description ? { description: task.description } : {}),
        ...(project !== undefined ? { project_id: project } : {}),
        ...(task.due === undefined ? {} : dueFields(task.due)),
        ...(task.priority !== undefined ? { priority: 5 - task.priority } : {}),
        ...(task.labels?.length ? { labels: task.labels } : {}),
      },
      schema: todoistTask,
      what: 'task',
    });
    return toTask(item, await projects(context));
  },

  // Reopens first, so the rest changes an open task, and completes last.
  async update(context: Context, id, change) {
    if (!segmentId(id)) throw taskNotFound(id);
    const url = `${API}/tasks/${encodeURIComponent(id)}`;
    const read = () => context.http.json(url, { schema: todoistTask, gone: 'null', what: 'task' });
    // A project the owner has not got is refused before anything changes.
    const project =
      change.project === undefined ? undefined : await projectId(context, change.project);
    let before = await read();
    if (before?.is_deleted) before = null;
    // Todoist may answer a completed task as gone: reopening it says whether it is there.
    if (!before && change.completed !== false) throw taskNotFound(id);
    const post = (path: string, json?: Record<string, unknown>) =>
      context.http.json(`${url}${path}`, {
        method: 'POST',
        json: json ?? {},
        gone: 'null',
        what: 'task',
      });
    if (change.completed === false && (!before || before.checked)) {
      if ((await post('/reopen')) === null) throw taskNotFound(id);
    }
    let latest: TodoistTask | null = before;
    if (project !== undefined && project !== before?.project_id) {
      const moved = await context.http.json(`${url}/move`, {
        method: 'POST',
        json: { project_id: project },
        schema: todoistTask,
        gone: 'null',
        what: 'task',
      });
      if (!moved) throw taskNotFound(id);
      latest = moved;
    }
    const fields = updateFields(change);
    if (Object.keys(fields).length > 0) {
      const updated = await context.http.json(url, {
        method: 'POST',
        json: fields,
        schema: todoistTask,
        gone: 'null',
        what: 'task',
      });
      if (!updated) throw taskNotFound(id);
      latest = updated;
    }
    if (change.completed === true && !before!.checked) {
      if ((await post('/close')) === null) throw taskNotFound(id);
    }
    const after = (await read()) ?? latest;
    if (!after) throw new ConnectorError('upstream_error', 'the changed task could not be read');
    const completed =
      change.completed === true ? true : change.completed === false ? false : after.checked;
    return { task: toTask(after, await projects(context)), completed };
  },

  link: (id) => `${APP}/task/${encodeURIComponent(id)}`,
};
