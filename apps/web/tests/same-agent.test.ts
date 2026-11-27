// An agent added again is one agent (Embassy D239): Home's Agents and the
// limits read each agent once, by `agent_id`, and keep a server's rows
// without one as they are.
import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';
import { liveAssistants } from '../app/pages/assistants';
import type { Credential } from '../app/types';

const row = (fields: Partial<Credential>): Credential => ({
  id: crypto.randomUUID(),
  name: 'Claude',
  kind: 'mcp_client',
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  created_at: '2026-11-01T10:00:00.000Z',
  client_id: crypto.randomUUID(),
  ...fields,
});

test('two registrations of one agent are one agent, the first listed', () => {
  const agent = crypto.randomUUID();
  const newer = row({ agent_id: agent, created_at: '2026-11-16T10:00:00.000Z' });
  const older = row({ agent_id: agent });
  const other = row({ name: 'ChatGPT', agent_id: crypto.randomUUID() });
  assert.deepEqual(
    liveAssistants([newer, older, other]).map((c) => c.id),
    [newer.id, other.id],
  );
});

test('a disconnected registration gives way to a working one of the same agent', () => {
  const agent = crypto.randomUUID();
  const gone = row({ agent_id: agent, revoked_at: '2026-11-15T10:00:00.000Z' });
  const working = row({ agent_id: agent });
  assert.deepEqual(
    liveAssistants([gone, working]).map((c) => c.id),
    [working.id],
  );
});

test('rows from a server without agent ids stay as they are', () => {
  const [a, b] = [row({}), row({})];
  assert.deepEqual(
    liveAssistants([a, b]).map((c) => c.id),
    [a.id, b.id],
  );
});
