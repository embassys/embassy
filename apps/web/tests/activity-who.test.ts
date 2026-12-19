// Who a use in Activity names: your own agent by its name on your own data as
// on what others share ("ChatGPT read 3 emails"), from the credential the use
// names, and "Your agent" only when that agent has no name to show.
import assert from 'node:assert/strict';
import { people } from '@embassys/people';
import { test } from 'vite-plus/test';
import { contextOf, whoOf } from '../app/pages/Activity';
import type { DirectionData, Perm } from '../app/pages/model';
import { yourAgentName } from '../app/plain';
import type { AccessEntry, Credential } from '../app/types';

const ME = { id: 'u1', handle: people.ada.handle, display_name: people.ada.name };
const RILEY = { id: 'u2', handle: people.riley.handle, display_name: people.riley.name };

const credential = (id: string, name: string, client_id: string): Credential => ({
  id,
  name,
  kind: 'mcp_client',
  client_id,
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  created_at: '2026-12-18T20:19:20.000Z',
});
/** ChatGPT by its metadata document, a client registered without a name, and one with only a placeholder. */
const CREDENTIALS = [
  credential('c-chatgpt', 'ChatGPT', 'https://chatgpt.com/oauth/client.json'),
  credential('c-nameless', 'Connected agent', '6f1c2d4e-opaque'),
  credential('c-host', 'Connected agent', 'https://agent.example/client.json'),
];

const perm = (grant_id: string, owner: typeof ME, requester: typeof ME) =>
  ({ g: { grant_id }, person: requester, self: owner.id === requester.id }) as unknown as Perm;
const DATA = {
  perms: [perm('g-own', ME, ME), perm('g-riley', ME, RILEY)],
  links: [],
  connections: [],
} as unknown as DirectionData;

const use = (fields: Partial<AccessEntry>): AccessEntry => ({
  occurred_at: '2026-12-18T20:19:55.457Z',
  grant_id: 'g-own',
  subject_kind: 'user',
  action: 'query',
  outcome: 'ok',
  denial_reason: null,
  records_returned: 3,
  fields_returned: [],
  trace_id: 't1',
  requester: ME,
  connector_slug: 'google_gmail',
  ...fields,
});

const ctx = contextOf(DATA, CREDENTIALS, ME.id);

test('your own agent on your own data is named by the credential it used', () => {
  assert.equal(whoOf(use({ credential_id: 'c-chatgpt' }), 'owner', ctx).name, 'ChatGPT');
  assert.equal(whoOf(use({ credential_id: 'c-chatgpt' }), 'requester', ctx).name, 'ChatGPT');
  // A metadata document's address names an agent that gave no name.
  assert.equal(whoOf(use({ credential_id: 'c-host' }), 'owner', ctx).name, 'agent.example');
});

test('"Your agent" only when the agent has no name to show', () => {
  assert.equal(whoOf(use({ credential_id: 'c-nameless' }), 'owner', ctx).name, 'Your agent');
  assert.equal(whoOf(use({ credential_id: 'c-nameless' }), 'requester', ctx).name, 'Your agent');
  assert.equal(whoOf(use({ credential_id: null }), 'owner', ctx).name, 'Your agent');
  assert.equal(whoOf(use({ credential_id: 'c-gone' }), 'owner', ctx).name, 'Your agent');
  assert.equal(yourAgentName(undefined), 'Your agent');
});

test('your own use is yours even when its permission is not among those loaded', () => {
  const unlisted = use({ grant_id: 'g-not-loaded', credential_id: 'c-chatgpt' });
  assert.deepEqual(whoOf(unlisted, 'owner', ctx), { name: 'ChatGPT', id: ME.id });
  // Without knowing who is signed in, the requester's name, as before.
  assert.equal(whoOf(unlisted, 'owner', contextOf(DATA, CREDENTIALS)).name, people.ada.name);
});

test('someone else’s agent on your data is named by that person', () => {
  const theirs = use({ grant_id: 'g-riley', requester: RILEY, credential_id: null });
  assert.deepEqual(whoOf(theirs, 'owner', ctx), { name: people.riley.name, id: RILEY.id });
});
