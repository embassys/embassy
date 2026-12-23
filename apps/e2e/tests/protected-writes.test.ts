/** Approved writes on real locked connections, with all provider HTTP handled in memory. */
import {
  approvalStatement,
  contexts,
  deviceKeyFromPrf,
  deviceStatement,
  lockAccountKey,
  makeSecret,
  openAccountKey,
  type Root,
  rootOf,
  sealTo,
  vouch,
} from '@embassys/keys';
import { createMockGoogle } from '@embassys/mock-google';
import { createMockMicrosoft } from '@embassys/mock-microsoft';
import { createMockTodoist } from '@embassys/mock-todoist';
import { people } from '@embassys/people';
import { createEmbassy } from '@embassys/server';
import {
  ADMIN,
  Browser,
  SECRET,
  assistantToken,
  linkOf,
  setUp,
  toolCall,
} from '@embassys/server/testing';
import { testStorage } from '@embassys/storage-postgres/testing';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';

const client = 'https://client.example/oauth/metadata.json';
const callback = 'https://client.example/callback';
const google = createMockGoogle();
const microsoft = createMockMicrosoft({ accounts: [{ id: 'second', email: people.noor.email }] });
const todoist = createMockTodoist();
const providers = [google, microsoft, todoist];
const mutations: string[] = [];
async function outbound(input: Request | URL | string, init?: RequestInit) {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.href === client)
    return Response.json({
      client_id: client,
      client_name: 'Example Agent',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  const mock = providers.find((m) => m.hosts.includes(url.host));
  if (!mock) throw new Error('unexpected host ' + url.host);
  if (req.method !== 'GET' && !url.pathname.includes('token')) mutations.push(url.pathname);
  return mock.fetch(req);
}

let harness: Awaited<ReturnType<typeof testStorage>>;
async function start(requestWaitMs = 0) {
  return (
    await createEmbassy({
      secret: SECRET,
      storage: harness.storage,
      platform: { fetch: outbound, fetchClientMetadata: outbound },
      timing: { requestWaitMs },
    })
  ).app;
}
let app: Awaited<ReturnType<typeof start>>;
const owner = new Browser(() => app);
let token: string;
let withoutCopy: string;
let mailId: string;
let userId: string;
let root: Root;

beforeAll(async () => {
  harness = await testStorage();
  app = await start();
  await setUp(owner);
  for (const provider of providers) {
    const { id, clientId, clientSecret } = provider;
    const saved = await owner.json('/v1/admin/connectors/' + id, { clientId, clientSecret });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const begin = await owner.json('/v1/connections/' + id + '/start', {});
    const { authorization_url } = await begin.json();
    const redirect = await outbound(authorization_url);
    const done = await owner.request(redirect.headers.get('location')!);
    expect(done.status, await done.clone().text()).toBe(302);
  }
  mailId = (await (await owner.request('/v1/connections')).json()).find(
    (c: { connector_slug: string }) => c.connector_slug === 'google_gmail',
  ).id;
  token = await assistantToken(() => app, owner, client, callback);
  userId = (await (await owner.request('/v1/me')).json()).id;
  const secret = await makeSecret();
  root = await rootOf(secret);
  const credentialId = await harness.addPasskey(userId);
  const device = await deviceKeyFromPrf(crypto.getRandomValues(new Uint8Array(32)));
  const set = await owner.json('/v1/keys/root', {
    vouch_public_key: root.vouchPublicKey,
    lock_public_key: root.lock.publicKey,
    device: {
      credential_id: credentialId,
      name: 'Laptop',
      public_key: device.publicKey,
      vouch: await vouch(
        root,
        deviceStatement({ userId, credentialId, publicKey: device.publicKey }),
      ),
      root_copy: await sealTo(
        device.publicKey,
        new TextEncoder().encode(secret),
        contexts.device(userId, credentialId),
      ),
    },
  });
  expect(set.status).toBe(201);
  expect(await (await owner.json('/v1/keys/lock', {})).json()).toEqual({ locked: 3 });
  withoutCopy = await assistantToken(() => app, owner, client, callback);
  mutations.length = 0;
}, 30000);
afterAll(() => harness.close());

const call = (name: string, args: Record<string, unknown>, bearer = token) =>
  toolCall(() => app, bearer, name, args);
const mail = (subject: string) => ({
  subject,
  body: 'A message',
  to: people.bob.email,
  account: people.kai.email,
});
const review = (id: unknown, approve = true, choice = {}) =>
  owner.json('/v1/reviews/' + id, { approve, ...choice });
const setting = async (state: string) => {
  const saved = await owner.request('/v1/connections/' + mailId + '/tools/email.send', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state }),
  });
  expect(saved.status).toBe(200);
};
async function approved(name: string, args: Record<string, unknown>, choice = {}) {
  const count = mutations.length;
  const held = await call(name, args);
  expect(held).toMatchObject({ status: 'pending_review' });
  expect(await (await review(held.review_id, true, choice)).json()).toMatchObject({
    status: 'running',
  });
  expect(mutations).toHaveLength(count);
  const result = await call(name, { ...args, request_id: held.request_id });
  expect(result).toMatchObject({ status: 'succeeded', review_id: held.review_id });
  return result.data as Record<string, unknown>;
}

test('approval survives a new server instance, and racing follow-ups only send once', async () => {
  const args = mail('First message');
  const held = await call('send_email', args);
  expect(held).toMatchObject({ status: 'pending_review' });
  app = await start();
  const decision = await review(held.review_id);
  expect(await decision.json()).toMatchObject({ status: 'running' });
  expect((await review(held.review_id)).status).toBe(409);
  expect(await (await owner.request('/v1/reviews')).json()).toEqual([]);
  expect(await call('send_email', args, withoutCopy)).toMatchObject({ error: 'account_locked' });
  await setting('blocked');
  expect(await call('send_email', args)).toMatchObject({ error: 'own_agent_blocked' });
  await setting('ask');
  expect(mutations).toHaveLength(0);
  app = await start();
  const results = await Promise.all([
    call('send_email', args),
    call('send_email', { ...args, request_id: held.request_id }),
  ]);
  expect(results.some((r) => r.status === 'succeeded')).toBe(true);
  const receipt = await call('send_email', args);
  expect(receipt).toMatchObject({ status: 'succeeded', review_id: held.review_id });
  expect(mutations).toEqual(['/gmail/v1/users/me/messages/send']);
  const events = await harness.storage.system.audit.list({
    subjectId: String(held.review_id),
    limit: 10,
  });
  expect(events.map((e) => e.action).sort()).toEqual([
    'execution.approved',
    'execution.created',
    'execution.dispatched',
    'execution.succeeded',
  ]);
});

test('a declined write stays declined, and Allowed uses the caller directly', async () => {
  const count = mutations.length;
  const args = mail('Decline');
  const held = await call('send_email', args);
  expect(await (await review(held.review_id, false)).json()).toMatchObject({ status: 'rejected' });
  expect(await call('send_email', { ...args, request_id: held.request_id })).toMatchObject({
    status: 'rejected',
  });
  expect(mutations).toHaveLength(count);
  await setting('allowed');
  expect(await call('send_email', mail('Direct'))).toMatchObject({ status: 'succeeded' });
  expect(mutations).toHaveLength(count + 1);
  await setting('ask');
});

test('the account chosen on the review sends the email', async () => {
  const { account: _, ...args } = mail('Choose the other account');
  await approved('send_email', args, { account: people.noor.email });
  expect(mutations.at(-1)).toMatch(/sendMail$/);
});

test('an approved message keeps its staged attachment', async () => {
  const args = { ...mail('Attachment'), account: people.noor.email };
  const staged = await call('send_email', {
    ...args,
    attachments: [{ filename: 'note.txt', media_type: 'text/plain', size_bytes: 4 }],
  });
  expect(staged.status).toBe('upload_required');
  const [offer] = staged.uploads as { upload_id: string; upload_token: string }[];
  const { upload_id, upload_token } = offer!;
  await call('upload_attachment', { upload_id, upload_token, content_text: 'note' });
  await approved('send_email', { ...args, attachment_ids: [upload_id] });
  expect(mutations.at(-1)).toMatch(/sendMail$/);
});

const event = {
  from: '2027-03-02T10:00:00Z',
  to: '2027-03-02T11:00:00Z',
  title: 'Meeting',
  timezone: 'UTC',
  account: people.kai.email,
};
test('calendar review preserves the writable destinations and the selected calendar', async () => {
  const held = await call('write_calendar', event);
  expect(held).toMatchObject({ status: 'pending_review' });
  const snapshot = await (await owner.request('/v1/reviews/' + held.review_id)).json();
  expect(snapshot.choices?.options).toHaveLength(2);
  const team = snapshot.choices.options.find(
    (o: { destination: string }) => o.destination === 'Team',
  );
  expect(
    (
      await review(held.review_id, true, {
        account: team.account_id,
        destination: team.destination_id,
      })
    ).status,
  ).toBe(200);
  expect(await call('write_calendar', event)).toMatchObject({ status: 'succeeded' });
  expect(
    google
      .getAccount(people.kai.email)
      ?.events.some((e) => e.calendarId === team.destination_id && e.summary === event.title),
  ).toBe(true);
});

test.each([people.kai.email, people.noor.email])(
  'calendar create, update and delete on %s',
  async (account) => {
    const { event_id } = await approved('write_calendar', {
      ...event,
      account,
      title: 'Planning',
      calendar: 'primary',
    });
    await approved('update_calendar', { account, event_id, title: 'Changed' });
    await approved('update_calendar', { account, event_id, delete: true });
  },
);
test('document creation and editing', async () => {
  const { document_id } = await approved('write_doc', {
    action: 'create',
    title: 'Notes',
    content: 'Start',
  });
  await approved('write_doc', { action: 'append', document: document_id, content: 'Finish' });
  expect(
    google.getAccount(people.kai.email)?.documents.find((d) => d.id === document_id)?.content,
  ).toContain('Finish');
});
test('task creation, update, completion and reopening', async () => {
  const { task_id } = await approved('write_task', { title: 'Book a room' });
  await approved('update_task', { task_id, title: 'Book two rooms' });
  await approved('update_task', { task_id, completed: true });
  await approved('update_task', { task_id, completed: false });
  expect(todoist.getAccount(people.kai.email)?.tasks.find((t) => t.id === task_id)).toMatchObject({
    content: 'Book two rooms',
    checked: false,
  });
});

test('a shared account runs the first approved request and a later review during an open call', async () => {
  const member = new Browser(() => app);
  const link = await linkOf(
    await owner.json('/v1/admin/invites', { email: people.bob.email, role: 'member' }),
  );
  await member.json('/v1/invites/accept', {
    token: link.split('/').at(-1),
    name: people.bob.name,
    password: 'member-password-1',
  });
  expect((await member.signIn(people.bob.email, 'member-password-1')).status).toBe(200);
  const other = await assistantToken(() => app, member, client, callback);
  const args = { target: ADMIN.email, to: people.bob.email, subject: 'Shared', body: 'Message' };
  const asked = await call('send_email', args, other);
  expect(asked).toMatchObject({ status: 'waiting' });
  const id = String(asked.request_id);
  const path = '/v1/requests/' + id;
  const keys = await (await owner.request(path + '/keys')).json();
  const account = keys.accounts.find((a: { id: string }) => a.id === mailId);
  const agent = keys.agents[0];
  const key = await openAccountKey(
    root,
    account.account_key,
    contexts.account(userId, account.connection_id),
  );
  const signature = await vouch(
    root,
    approvalStatement({
      permissionId: id,
      ownerId: userId,
      holderId: keys.holder_id,
      capability: keys.capability,
      connectionIds: [account.connection_id],
      agentKeyIds: [agent.id],
      holderLockKey: null,
    }),
  );
  const count = mutations.length;
  const decision = await owner.json(path + '/approve', {
    connection_ids: [mailId],
    validity_days: 7,
    device_approval: {
      signature,
      accounts: [
        {
          connection_id: account.connection_id,
          copies: [
            {
              agent_key_id: agent.id,
              account_key: await lockAccountKey(
                agent.public_key,
                key,
                contexts.agent(id, account.connection_id, agent.id),
              ),
            },
          ],
        },
      ],
    },
  });
  expect(decision.status, await decision.clone().text()).toBe(201);
  expect(mutations).toHaveLength(count);
  expect(await call('send_email', { ...args, request_id: id }, other)).toMatchObject({
    status: 'succeeded',
  });

  app = await start(5000);
  const pending = call('send_email', { ...args, subject: 'Next message' }, other);
  const reviews = async () => (await owner.request('/v1/reviews')).json();
  await expect.poll(reviews).toHaveLength(1);
  const [held] = await reviews();
  expect((await review(held.review_id)).status).toBe(200);
  expect(await pending).toMatchObject({ status: 'succeeded' });
  app = await start();
  const last = { ...args, subject: 'Revoked before dispatch' };
  const waiting = await call('send_email', last, other);
  expect(waiting.status).toBe('pending_review');
  expect((await review(waiting.review_id)).status).toBe(200);
  expect((await owner.json('/v1/grants/' + id + '/revoke', {})).status).toBe(200);
  expect(await call('send_email', { ...last, request_id: id }, other)).toMatchObject({
    status: 'permission_inactive',
  });
  expect(mutations).toHaveLength(count + 2);
}, 15000);
