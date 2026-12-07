/**
 * In-memory mock HTTP server for Todoist OAuth2 (including strict refresh
 * token rotation) and Todoist API v1 (user, projects, tasks, filter, create,
 * update, move, close and reopen).
 */
import { createHash } from 'node:crypto';
import {
  empty,
  json,
  originalHost,
  startMockServer,
  text,
  type MockProvider,
  type RunningMockServer,
  type StartMockOptions,
} from '@embassys/mock-provider';
import { people } from '@embassys/people';

export const TODOIST_MOCK_HOSTS = ['app.todoist.com', 'api.todoist.com'] as const;

export interface MockTodoistProject {
  id: string;
  name: string;
}

export interface MockTodoistTask {
  id: string;
  content: string;
  description?: string;
  project_id: string;
  due?: { date: string; string?: string; datetime?: string } | null;
  priority?: number;
  labels?: string[];
  checked?: boolean;
  is_deleted?: boolean;
  added_at?: string;
}

export interface MockTodoistAccount {
  id: string;
  email: string;
  fullName: string;
  accessToken?: string;
  refreshToken?: string;
  projects?: MockTodoistProject[];
  tasks?: MockTodoistTask[];
}

export interface MockTodoistOptions {
  clientId?: string;
  clientSecret?: string;
  accounts?: MockTodoistAccount[];
  autoApprove?: boolean;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge?: string;
  userId: string;
}

interface AccountState {
  id: string;
  email: string;
  fullName: string;
  projects: MockTodoistProject[];
  tasks: MockTodoistTask[];
}

function base64url(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function sha256Base64url(value: string): string {
  return base64url(createHash('sha256').update(value).digest());
}

/** Classifies a Todoist OAuth / API v1 URL into a canonical endpoint signature for parity checks. */
export function classifyTodoistEndpoint(method: string, url: URL): string | null {
  const host = url.host.toLowerCase();
  const path = url.pathname;
  if (host !== 'app.todoist.com' && host !== 'api.todoist.com') return null;
  if (path === '/oauth/authorize') return `${method} /oauth/authorize`;
  if (path === '/oauth/access_token') return `${method} /oauth/access_token`;
  if (path === '/api/v1/user') return `${method} /api/v1/user`;
  if (path === '/api/v1/projects') return `${method} /api/v1/projects`;
  if (path === '/api/v1/tasks') return `${method} /api/v1/tasks`;
  if (path === '/api/v1/tasks/filter') return `${method} /api/v1/tasks/filter`;
  if (/^\/api\/v1\/tasks\/[^/]+\/move$/.test(path)) return `${method} /api/v1/tasks/:id/move`;
  if (/^\/api\/v1\/tasks\/[^/]+\/close$/.test(path)) return `${method} /api/v1/tasks/:id/close`;
  if (/^\/api\/v1\/tasks\/[^/]+\/reopen$/.test(path)) return `${method} /api/v1/tasks/:id/reopen`;
  if (/^\/api\/v1\/tasks\/[^/]+$/.test(path)) return `${method} /api/v1/tasks/:id`;
  return `${method} ${path}`;
}

function defaultSeedAccounts(): MockTodoistAccount[] {
  return [
    {
      id: 'todoist-user-kai',
      email: people.kai.email,
      fullName: people.kai.name,
      accessToken: 'todoist-access-kai',
      refreshToken: 'todoist-refresh-kai',
      projects: [
        { id: 'proj-inbox', name: 'Inbox' },
        { id: 'proj-work', name: 'Work' },
      ],
      tasks: [
        {
          id: 'task-1',
          content: 'Ship mock servers',
          description: 'Cover Google, Microsoft and Todoist',
          project_id: 'proj-work',
          due: { date: '2026-10-25', string: 'Oct 25' },
          priority: 4,
          labels: ['e2e'],
          checked: false,
          is_deleted: false,
          added_at: '2026-10-20T09:00:00Z',
        },
        {
          id: 'task-2',
          content: 'Buy milk',
          project_id: 'proj-inbox',
          due: { date: '2026-10-28', string: 'Oct 28' },
          priority: 1,
          labels: [],
          checked: false,
          is_deleted: false,
          added_at: '2026-10-21T10:00:00Z',
        },
      ],
    },
  ];
}

function formatTask(t: MockTodoistTask) {
  return {
    id: t.id,
    content: t.content,
    description: t.description ?? '',
    project_id: t.project_id,
    due: t.due ?? null,
    priority: t.priority ?? 1,
    labels: t.labels ?? [],
    checked: Boolean(t.checked),
    is_deleted: Boolean(t.is_deleted),
    added_at: t.added_at ?? '2026-10-20T09:00:00Z',
  };
}

function parseDue(input: { due_date?: string; due_string?: string }): MockTodoistTask['due'] {
  if (input.due_string?.trim().toLowerCase() === 'no date') return null;
  if (input.due_date) return { date: input.due_date, string: input.due_date };
  if (input.due_string) {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    return { date: tomorrow, string: input.due_string };
  }
  return undefined;
}

function matchesTodoistFilter(task: MockTodoistTask, query: string): boolean {
  const dueBefore = /due before:\s*(\d{4}-\d{2}-\d{2})/i.exec(query);
  if (dueBefore) {
    const taskDate = task.due?.date?.slice(0, 10);
    if (!taskDate || !(taskDate < dueBefore[1]!)) return false;
  }
  const createdAfter = /created after:\s*(\d{4}-\d{2}-\d{2})/i.exec(query);
  if (createdAfter) {
    const addedDate = task.added_at?.slice(0, 10);
    if (!addedDate || !(addedDate > createdAfter[1]!)) return false;
  }
  const createdBefore = /created before:\s*(\d{4}-\d{2}-\d{2})/i.exec(query);
  if (createdBefore) {
    const addedDate = task.added_at?.slice(0, 10);
    if (!addedDate || !(addedDate < createdBefore[1]!)) return false;
  }
  return true;
}

export interface TodoistMockProvider extends MockProvider {
  readonly clientId: string;
  readonly clientSecret: string;
  seedAccount(account: MockTodoistAccount): { accessToken: string; refreshToken: string };
  addTask(email: string, task: MockTodoistTask): void;
  setFault(endpoint: string, responder: (() => Response) | null): void;
  getAccount(email: string): AccountState | undefined;
}

/** Creates an in-memory Todoist mock provider. */
export function createMockTodoist(options: MockTodoistOptions = {}): TodoistMockProvider {
  const clientId = options.clientId ?? 'mock_todoist_client_id';
  const clientSecret = options.clientSecret ?? 'mock_todoist_client_secret';
  const autoApprove = options.autoApprove ?? true;

  const accountsById = new Map<string, AccountState>();
  const accessTokens = new Map<string, string>();
  const activeRefreshTokens = new Map<string, string>();
  const revokedRefreshTokens = new Set<string>();
  const authCodes = new Map<string, AuthCodeRecord>();
  const requestIds = new Map<string, string>();
  const faults = new Map<string, () => Response>();
  let seq = 1;

  function loadSeed() {
    accountsById.clear();
    accessTokens.clear();
    activeRefreshTokens.clear();
    revokedRefreshTokens.clear();
    authCodes.clear();
    requestIds.clear();
    faults.clear();
    seq = 1;
    for (const acc of options.accounts ?? defaultSeedAccounts()) {
      seedAccount(acc);
    }
  }

  function seedAccount(account: MockTodoistAccount) {
    const state: AccountState = {
      id: account.id,
      email: account.email,
      fullName: account.fullName,
      projects: structuredClone(account.projects ?? [{ id: 'proj-inbox', name: 'Inbox' }]),
      tasks: structuredClone(account.tasks ?? []),
    };
    accountsById.set(account.id, state);
    const accessToken = account.accessToken ?? `todoist-access-${account.id}-${seq++}`;
    const refreshToken = account.refreshToken ?? `todoist-refresh-${account.id}-${seq++}`;
    accessTokens.set(accessToken, account.id);
    activeRefreshTokens.set(refreshToken, account.id);
    return { accessToken, refreshToken };
  }

  function accountByEmail(email: string): AccountState | undefined {
    for (const acc of accountsById.values()) {
      if (acc.email.toLowerCase() === email.toLowerCase()) return acc;
    }
    return undefined;
  }

  function authenticate(request: Request): AccountState | Response {
    const auth = request.headers.get('authorization');
    if (!auth?.startsWith('Bearer ')) {
      return json({ error: 'Unauthorized', error_tag: 'AUTH_INVALID' }, 401);
    }
    const token = auth.slice('Bearer '.length).trim();
    const userId = accessTokens.get(token);
    const account = userId ? accountsById.get(userId) : undefined;
    if (!account) return json({ error: 'Unauthorized', error_tag: 'AUTH_INVALID' }, 401);
    return account;
  }

  loadSeed();

  return {
    id: 'todoist',
    hosts: TODOIST_MOCK_HOSTS,
    clientId,
    clientSecret,
    classify: classifyTodoistEndpoint,
    seedAccount,
    addTask(email, task) {
      const acc = accountByEmail(email);
      if (!acc) throw new Error(`Unknown mock Todoist account: ${email}`);
      acc.tasks.push(structuredClone(task));
    },
    setFault(endpoint, responder) {
      if (responder === null) faults.delete(endpoint);
      else faults.set(endpoint, responder);
    },
    getAccount: accountByEmail,
    reset: loadSeed,

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const logicalHost = originalHost(request);
      const logicalUrl = new URL(url.pathname + url.search, `https://${logicalHost}`);
      const endpoint = classifyTodoistEndpoint(request.method, logicalUrl);

      const injected = (endpoint && faults.get(endpoint)) || faults.get('*');
      if (injected) return injected();

      const path = url.pathname;
      const method = request.method;

      // --- OAuth authorize ---
      if (path === '/oauth/authorize' && method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const reqClientId = url.searchParams.get('client_id') ?? '';
        const scope = url.searchParams.get('scope') ?? 'data:read_write';
        const codeChallenge = url.searchParams.get('code_challenge') ?? undefined;
        const chosen = [...accountsById.values()][0];
        if (!chosen || !redirectUri) return json({ error: 'invalid_request' }, 400);
        if (reqClientId !== clientId) return json({ error: 'invalid_client' }, 400);
        const code = `todoist-code-${seq++}`;
        authCodes.set(code, {
          code,
          clientId: reqClientId,
          redirectUri,
          scope,
          ...(codeChallenge ? { codeChallenge } : {}),
          userId: chosen.id,
        });
        const callback = new URL(redirectUri);
        callback.searchParams.set('code', code);
        if (state) callback.searchParams.set('state', state);
        if (autoApprove) {
          return new Response(null, { status: 302, headers: { location: callback.toString() } });
        }
        return text(
          `<!doctype html><html><body><h1>Mock Todoist Consent</h1><a id="approve" href="${callback.toString()}">Allow ${chosen.email}</a></body></html>`,
          200,
          'text/html; charset=utf-8',
        );
      }

      // --- OAuth token & refresh (strict rotation) ---
      if (path === '/oauth/access_token' && method === 'POST') {
        const params = new URLSearchParams(await request.text());
        const grantType = params.get('grant_type');
        const cid = params.get('client_id');
        const csec = params.get('client_secret');
        if (cid !== clientId || csec !== clientSecret) {
          return json({ error: 'invalid_client' }, 401);
        }
        if (grantType === 'authorization_code') {
          const code = params.get('code') ?? '';
          const redirectUri = params.get('redirect_uri') ?? '';
          const verifier = params.get('code_verifier') ?? '';
          const rec = authCodes.get(code);
          if (!rec || rec.redirectUri !== redirectUri || rec.clientId !== cid) {
            return json({ error: 'invalid_grant' }, 400);
          }
          if (rec.codeChallenge && sha256Base64url(verifier) !== rec.codeChallenge) {
            return json({ error: 'invalid_grant' }, 400);
          }
          authCodes.delete(code);
          const accessToken = `todoist-access-${rec.userId}-${seq++}`;
          const refreshToken = `todoist-refresh-${rec.userId}-${seq++}`;
          accessTokens.set(accessToken, rec.userId);
          activeRefreshTokens.set(refreshToken, rec.userId);
          return json({
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: rec.scope,
          });
        }
        if (grantType === 'refresh_token') {
          const rt = params.get('refresh_token') ?? '';
          if (revokedRefreshTokens.has(rt)) {
            // Reusing a rotated refresh token fails with invalid_grant as Todoist does.
            return json({ error: 'invalid_grant' }, 400);
          }
          const userId = activeRefreshTokens.get(rt);
          if (!userId) return json({ error: 'invalid_grant' }, 400);
          activeRefreshTokens.delete(rt);
          revokedRefreshTokens.add(rt);
          const accessToken = `todoist-access-${userId}-${seq++}`;
          const nextRefresh = `todoist-refresh-${userId}-${seq++}`;
          accessTokens.set(accessToken, userId);
          activeRefreshTokens.set(nextRefresh, userId);
          return json({
            access_token: accessToken,
            refresh_token: nextRefresh,
            token_type: 'Bearer',
            expires_in: 3600,
          });
        }
        return json({ error: 'unsupported_grant_type' }, 400);
      }

      // Authenticated API v1 endpoints.
      const account = authenticate(request);
      if (account instanceof Response) return account;

      // --- User ---
      if (path === '/api/v1/user' && method === 'GET') {
        return json({
          id: account.id,
          email: account.email,
          full_name: account.fullName,
          days_off: [],
          onboarding_use_cases: [],
        });
      }

      // --- Projects ---
      if (path === '/api/v1/projects' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? 200);
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        const slice = account.projects.slice(offset, offset + limit);
        const nextOffset = offset + limit;
        return json({
          results: slice,
          next_cursor: nextOffset < account.projects.length ? String(nextOffset) : null,
        });
      }

      // --- Tasks filter ---
      if (path === '/api/v1/tasks/filter' && method === 'GET') {
        const query = url.searchParams.get('query') ?? '';
        const limit = Number(url.searchParams.get('limit') ?? 50);
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        const matched = account.tasks
          .filter((t) => !t.checked && !t.is_deleted)
          .filter((t) => matchesTodoistFilter(t, query));
        const slice = matched.slice(offset, offset + limit);
        const nextOffset = offset + limit;
        return json({
          results: slice.map(formatTask),
          next_cursor: nextOffset < matched.length ? String(nextOffset) : null,
        });
      }

      // --- Tasks list & create ---
      if (path === '/api/v1/tasks') {
        if (method === 'GET') {
          const projectId = url.searchParams.get('project_id');
          const limit = Number(url.searchParams.get('limit') ?? 50);
          const offset = Number(url.searchParams.get('cursor') ?? 0);
          const matched = account.tasks
            .filter((t) => !t.checked && !t.is_deleted)
            .filter((t) => !projectId || t.project_id === projectId);
          const slice = matched.slice(offset, offset + limit);
          const nextOffset = offset + limit;
          return json({
            results: slice.map(formatTask),
            next_cursor: nextOffset < matched.length ? String(nextOffset) : null,
          });
        }
        if (method === 'POST') {
          const reqId = request.headers.get('x-request-id');
          if (reqId && requestIds.has(reqId)) {
            const existing = account.tasks.find((t) => t.id === requestIds.get(reqId));
            if (existing) return json(formatTask(existing));
          }
          const body = (await request.json()) as {
            content?: string;
            description?: string;
            project_id?: string;
            due_date?: string;
            due_string?: string;
            priority?: number;
            labels?: string[];
          };
          const inbox = account.projects[0]?.id ?? 'proj-inbox';
          const due = parseDue(body);
          const created: MockTodoistTask = {
            id: `task-${seq++}`,
            content: body.content ?? '',
            description: body.description ?? '',
            project_id: body.project_id ?? inbox,
            due: due === undefined ? null : due,
            priority: body.priority ?? 1,
            labels: body.labels ?? [],
            checked: false,
            is_deleted: false,
            added_at: new Date().toISOString(),
          };
          account.tasks.push(created);
          if (reqId) requestIds.set(reqId, created.id);
          return json(formatTask(created));
        }
      }

      // --- Task move ---
      const moveMatch = /^\/api\/v1\/tasks\/([^/]+)\/move$/.exec(path);
      if (moveMatch && method === 'POST') {
        const id = decodeURIComponent(moveMatch[1]!);
        const task = account.tasks.find((t) => t.id === id && !t.is_deleted);
        if (!task) return json({ error: 'Task not found', error_tag: 'NOT_FOUND' }, 404);
        const body = (await request.json()) as { project_id?: string };
        if (body.project_id) task.project_id = body.project_id;
        return json(formatTask(task));
      }

      // --- Task close ---
      const closeMatch = /^\/api\/v1\/tasks\/([^/]+)\/close$/.exec(path);
      if (closeMatch && method === 'POST') {
        const id = decodeURIComponent(closeMatch[1]!);
        const task = account.tasks.find((t) => t.id === id && !t.is_deleted);
        if (!task) return json({ error: 'Task not found', error_tag: 'NOT_FOUND' }, 404);
        task.checked = true;
        return empty(204);
      }

      // --- Task reopen ---
      const reopenMatch = /^\/api\/v1\/tasks\/([^/]+)\/reopen$/.exec(path);
      if (reopenMatch && method === 'POST') {
        const id = decodeURIComponent(reopenMatch[1]!);
        const task = account.tasks.find((t) => t.id === id && !t.is_deleted);
        if (!task) return json({ error: 'Task not found', error_tag: 'NOT_FOUND' }, 404);
        task.checked = false;
        return empty(204);
      }

      // --- Task get, update & delete ---
      const taskMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path);
      if (taskMatch) {
        const id = decodeURIComponent(taskMatch[1]!);
        const idx = account.tasks.findIndex((t) => t.id === id && !t.is_deleted);
        if (idx < 0) return json({ error: 'Task not found', error_tag: 'NOT_FOUND' }, 404);
        const task = account.tasks[idx]!;
        if (method === 'DELETE') {
          task.is_deleted = true;
          return empty(204);
        }
        if (method === 'GET') {
          return json(formatTask(task));
        }
        if (method === 'POST') {
          const body = (await request.json()) as {
            content?: string;
            description?: string;
            due_date?: string;
            due_string?: string;
            priority?: number;
            labels?: string[];
          };
          if (body.content !== undefined) task.content = body.content;
          if (body.description !== undefined) task.description = body.description;
          const due = parseDue(body);
          if (due !== undefined) task.due = due;
          if (body.priority !== undefined) task.priority = body.priority;
          if (body.labels !== undefined) task.labels = body.labels;
          return json(formatTask(task));
        }
      }

      return json({ error: `Mock Todoist endpoint not implemented: ${method} ${path}` }, 404);
    },
  };
}

/** Starts a real local HTTP server running the Todoist mock provider. */
export function startMockTodoist(
  options: MockTodoistOptions & StartMockOptions = {},
): Promise<RunningMockServer<TodoistMockProvider>> {
  return startMockServer(createMockTodoist(options), options);
}
