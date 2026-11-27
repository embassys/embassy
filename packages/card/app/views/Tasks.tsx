import type { ResultData, SharedRecord } from "../types.ts";
import { Empty, Heading } from "./common.tsx";
import { DAY, shortDate } from "./format.ts";

// Shared tasks (tasks.list), drawn like a reminders list: grouped by project,
// an empty circle before each (nothing can be ticked from the card), and the
// due date, in red only once it has passed. Task text is provider text and
// renders as text nodes.

const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;

/** The local calendar day of a due date: a plain date stays that date. */
function dueDay(due: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) return due;
  const at = Date.parse(due);
  if (!Number.isFinite(at)) return undefined;
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function today(now: number) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "Today", "Tomorrow", "Yesterday" or the date, and whether it has passed. */
export function dueLabel(due: string, now = Date.now()): { label: string; overdue: boolean } | undefined {
  const day = dueDay(due);
  if (!day) return undefined;
  const days = Math.round((Date.parse(day + "T00:00Z") - Date.parse(today(now) + "T00:00Z")) / DAY);
  const label = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday" : shortDate(day + "T12:00:00Z", "UTC");
  return { label, overdue: days < 0 };
}

export function TasksView({data, owner}: {data: ResultData; owner?: string}) {
  const tasks = (data.records ?? []).filter((t): t is SharedRecord => !!t && typeof t === "object");
  if (!tasks.length) return <>
    <Heading icon="check" title="Tasks" count={0} />
    <Empty title="No open tasks" message={`${owner || "The owner"} approved sharing this result.`} icon="check" />
  </>;
  const groups = new Map<string, SharedRecord[]>();
  for (const task of tasks) {
    const project = text(task.project) ?? "No project";
    groups.set(project, [...(groups.get(project) ?? []), task]);
  }
  return <section class="tasks-view" aria-label="Tasks">
    <Heading icon="check" title="Tasks" count={tasks.length} />
    {[...groups].map(([project, list]) => <div class="task-group" key={project}>
      <h3 class="task-project">{project}<span>{list.length}</span></h3>
      <ul class="task-list">
        {list.map((task, i) => {
          const due = text(task.due) ? dueLabel(task.due as string) : undefined;
          return <li class="task-row" key={i}>
            <span class="task-circle" aria-hidden="true" />
            <div class="task-copy">
              <p class="task-title">{text(task.title) ?? "Untitled task"}</p>
              {text(task.description) && <p class="task-note">{task.description as string}</p>}
            </div>
            {(due || text(task.due_text)) && <span class={due?.overdue ? "task-due overdue" : "task-due"}>{text(task.due_text) && !due ? task.due_text as string : due!.label}</span>}
          </li>;
        })}
      </ul>
    </div>)}
    <p class="sharing-note">Open tasks only. They can’t be ticked off from here.</p>
  </section>;
}
