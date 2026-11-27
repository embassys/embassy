/** Todoist's answers as the tests give them, in Todoist's own shapes. */

export const todoistProjects = [
  { id: 'p-inbox', name: 'Inbox' },
  { id: 'p-groceries', name: 'Groceries' },
];

const task = (over: { id: string } & Record<string, unknown>) => ({
  user_id: 'u1',
  project_id: 'p-inbox',
  section_id: null,
  parent_id: null,
  labels: [],
  description: '',
  due: null,
  priority: 1,
  checked: false,
  is_deleted: false,
  added_at: '2026-10-20T09:00:00.000000Z',
  ...over,
});

export const todoistTasks = [
  task({
    id: 't1',
    content: 'Call the dentist',
    priority: 4,
    due: { date: '2026-10-24', string: 'Oct 24', is_recurring: false },
  }),
  task({
    id: 't2',
    content: 'Milk',
    project_id: 'p-groceries',
    labels: ['shop'],
    description: 'Oat, 2 cartons',
    due: {
      date: '2026-10-23T17:00:00Z',
      datetime: '2026-10-23T17:00:00Z',
      string: 'today at 5pm',
      is_recurring: false,
    },
  }),
  task({ id: 't3', content: 'Read a book', priority: 2 }),
];
