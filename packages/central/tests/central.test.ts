import { describe, expect, test } from 'vite-plus/test';
import {
  CentralError,
  createFederation,
  generatePrivateText,
  loadPrivate,
  type Federation,
} from '../src/index.ts';

async function federation(answer: () => Response, options: { apiKey?: string } = {}) {
  const calls: Request[] = [];
  const signingKey = await loadPrivate(await generatePrivateText());
  const tenant: Federation = createFederation('embassys-tenant/1', {
    identity: {
      name: 'acme',
      displayName: 'Acme',
      publicUrl: 'https://acme.example',
      signingKey,
      previousPublicKeys: [],
      acceptsExternal: false,
      softwareVersion: null,
      mcpUrl: 'https://acme.example/mcp',
      features: [],
    },
    centralUrl: 'https://central.example/',
    apiKey: options.apiKey ?? null,
    nonces: { remember: async () => true },
    fetch: async (input, init) => {
      calls.push(new Request(input, init));
      return answer();
    },
  });
  return { tenant, calls };
}

describe('email through central', () => {
  test('posts the message as a template to the email API, signed, with the API key and an idempotency key', async () => {
    const { tenant, calls } = await federation(
      () =>
        Response.json({ id: 'm1', status: 'queued', recipients: { accepted: [], suppressed: [] } }),
      { apiKey: 'emb_live_test' },
    );
    const sent = await tenant.central.sendMail({
      kind: 'invite',
      to: 'friend@example.com',
      url: 'https://acme.example/invite/abc',
      invitedBy: 'Ann',
    });
    expect(sent).toEqual({ id: 'm1', status: 'queued' });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://central.example/v1/email/send');
    expect(call.headers.get('signature-input')).toContain('keyid="acme#');
    expect(call.headers.get('authorization')).toBe('Bearer emb_live_test');
    expect(call.headers.get('idempotency-key')).toMatch(/^mail-invite-[0-9a-f]{32}$/);
    // Central writes the message from the template.
    expect(await call.json()).toEqual({
      template: 'invite',
      to: 'friend@example.com',
      params: { url: 'https://acme.example/invite/abc', invited_by: 'Ann' },
    });
  });

  test('each kind is sent as its template with its parameters', async () => {
    const { tenant, calls } = await federation(() => Response.json({ id: 'm', status: 'queued' }));
    await tenant.central.sendMail({
      kind: 'request',
      to: 'owner@example.com',
      url: 'https://acme.example/app/requests/r1',
      requestedBy: 'Zara',
      asks: 'wants to see your calendar',
    });
    await tenant.central.sendMail({
      kind: 'reset-password',
      to: 'owner@example.com',
      url: 'https://acme.example/app/reset?token=t',
    });
    expect(await Promise.all(calls.map((call) => call.json()))).toEqual([
      {
        template: 'request',
        to: 'owner@example.com',
        params: {
          url: 'https://acme.example/app/requests/r1',
          requested_by: 'Zara',
          asks: 'wants to see your calendar',
        },
      },
      {
        template: 'reset-password',
        to: 'owner@example.com',
        params: { url: 'https://acme.example/app/reset?token=t' },
      },
    ]);
  });

  test('a request names who asks as checked, and a central that refuses that gets the name only (D139)', async () => {
    const answers = [
      Response.json(
        {
          error: 'email_invalid',
          problems: [{ field: 'params.asker_address', reason: 'param_unknown' }],
        },
        { status: 422 },
      ),
      Response.json({ id: 'm', status: 'queued' }),
    ];
    const { tenant, calls } = await federation(() => answers.shift()!);
    const sent = await tenant.central.sendMail({
      kind: 'request',
      to: 'owner@example.com',
      url: 'https://acme.example/app/requests/r1',
      requestedBy: 'Zara',
      asks: 'wants to see your calendar',
      askerAddress: 'zara@family',
      askerServer: 'family',
    });
    expect(sent).toEqual({ id: 'm', status: 'queued' });
    const params = {
      url: 'https://acme.example/app/requests/r1',
      requested_by: 'Zara',
      asks: 'wants to see your calendar',
    };
    expect(await Promise.all(calls.map((call) => call.json()))).toEqual([
      {
        template: 'request',
        to: 'owner@example.com',
        params: { ...params, asker_address: 'zara@family', asker_server: 'family' },
      },
      { template: 'request', to: 'owner@example.com', params },
    ]);
    expect(calls[0]!.headers.get('idempotency-key')).toBe(calls[1]!.headers.get('idempotency-key'));
  });

  test('a request to a guest is its own template, with every link and the server’s name', async () => {
    const { tenant, calls } = await federation(() => Response.json({ id: 'm', status: 'queued' }));
    const guest = {
      kind: 'guest_request' as const,
      to: 'guest@example.com',
      url: 'https://acme.example/api/auth/first-sign-in?token=t',
      askerName: 'Max',
      askerEmail: 'max@example.com',
      kindLabel: 'see your calendar',
      declineUrl: 'https://acme.example/requests/r1/decline?t=d',
      unsubscribeUrl: 'https://acme.example/unsubscribe?t=u',
    };
    await tenant.central.sendMail(guest);
    await tenant.central.sendMail({
      ...guest,
      appStoreUrl: 'https://apps.apple.com/app/id1',
      // Not a store central takes: left out rather than refused.
      playStoreUrl: 'https://apps.example/a',
    });
    const params = {
      server_name: 'Acme',
      asker_name: 'Max',
      asker_email: 'max@example.com',
      kind_label: 'see your calendar',
      open_url: 'https://acme.example/api/auth/first-sign-in?token=t',
      decline_url: 'https://acme.example/requests/r1/decline?t=d',
      unsubscribe_url: 'https://acme.example/unsubscribe?t=u',
    };
    expect(await Promise.all(calls.map((call) => call.json()))).toEqual([
      { template: 'guest_request', to: 'guest@example.com', params },
      {
        template: 'guest_request',
        to: 'guest@example.com',
        params: { ...params, app_store_url: 'https://apps.apple.com/app/id1' },
      },
    ]);
    expect(calls[0]!.headers.get('idempotency-key')).toMatch(/^mail-guest_request-[0-9a-f]{32}$/);
  });

  test('a change to the server’s settings names what changed as fixed values (D149)', async () => {
    const { tenant, calls } = await federation(() => Response.json({ id: 'm', status: 'queued' }));
    await tenant.central.sendMail({
      kind: 'settings_changed',
      to: 'admin@example.com',
      url: 'https://acme.example/app/admin/server?changed=1',
      acceptsExternal: false,
    });
    expect(await calls[0]!.json()).toEqual({
      template: 'settings_changed',
      to: 'admin@example.com',
      params: { url: 'https://acme.example/app/admin/server?changed=1', accepts_external: 'false' },
    });
  });

  test('the same message keeps its idempotency key, another gets a new one', async () => {
    const { tenant, calls } = await federation(() => Response.json({ id: 'm', status: 'queued' }));
    const request = {
      kind: 'request' as const,
      to: 'owner@example.com',
      url: 'https://acme.example/app/requests/r1',
      requestedBy: 'Max',
      asks: 'wants to see your calendar events',
    };
    await tenant.central.sendMail(request);
    await tenant.central.sendMail(request);
    await tenant.central.sendMail({ ...request, url: 'https://acme.example/app/requests/r2' });
    const keys = calls.map((call) => call.headers.get('idempotency-key'));
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(calls[0]!.headers.get('authorization')).toBeNull();
  });

  test('a refusal rejects with central’s reason', async () => {
    const { tenant } = await federation(() =>
      Response.json({ error: 'rate_limited_minute' }, { status: 429 }),
    );
    const failure = await tenant.central
      .sendMail({ kind: 'reset-password', to: 'a@example.com', url: 'https://acme.example/r' })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CentralError);
    expect(failure).toMatchObject({ reason: 'rate_limited_minute', status: 429 });
  });
});

describe('the API key on other central calls', () => {
  test('register and sync carry it when set', async () => {
    const entry = {
      name: 'acme',
      public_url: 'https://acme.example',
      status: 'pending',
      keys: [],
    };
    const { tenant, calls } = await federation(() => Response.json(entry), {
      apiKey: 'emb_live_test',
    });
    await tenant.central.register();
    await tenant.central.sync();
    expect(calls.map((call) => call.headers.get('authorization'))).toEqual([
      'Bearer emb_live_test',
      'Bearer emb_live_test',
    ]);
  });
});

describe('reports to Embassys', () => {
  const report = {
    server: 'beta',
    handle: 'bob',
    category: 'harassment',
    note: 'Keeps asking for my location.',
    reporter: 'a'.repeat(64),
    capability: 'location.current',
  } as const;

  test('posts who is reported, why and the reporter’s hash, signed, with the API key', async () => {
    const { tenant, calls } = await federation(
      () => Response.json({ id: 'r1', status: 'received' }, { status: 201 }),
      { apiKey: 'emb_live_test' },
    );
    expect(await tenant.central.report(report)).toEqual({ id: 'r1', status: 'received' });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://central.example/v1/reports');
    expect(call.headers.get('signature-input')).toContain('keyid="acme#');
    expect(call.headers.get('authorization')).toBe('Bearer emb_live_test');
    expect(await call.json()).toEqual({
      reported: { server: 'beta', handle: 'bob' },
      category: 'harassment',
      note: 'Keeps asking for my location.',
      reporter: 'a'.repeat(64),
      capability: 'location.current',
    });
  });

  test('a report sent already today is a duplicate, and a refusal is central’s reason', async () => {
    const duplicate = await federation(() => Response.json({ id: 'r1', status: 'duplicate' }));
    expect(await duplicate.tenant.central.report(report)).toEqual({
      id: 'r1',
      status: 'duplicate',
    });
    const refused = await federation(() =>
      Response.json({ error: 'tenant_not_found' }, { status: 404 }),
    );
    await expect(refused.tenant.central.report(report)).rejects.toEqual(
      new CentralError('tenant_not_found', 404),
    );
  });
});

describe("central's push relay (D145)", () => {
  test('registers a token for a handle, sends a sealed push by handle and forgets it, with the API key', async () => {
    let answer: unknown = { handle: 'rly_' + 'a'.repeat(32) };
    const { tenant, calls } = await federation(() => Response.json(answer), {
      apiKey: 'emb_live_test',
    });
    expect(
      await tenant.central.registerDevice({
        platform: 'apns',
        appId: 'ai.embassys.app',
        environment: 'production',
        token: 'ab'.repeat(32),
      }),
    ).toEqual({ handle: 'rly_' + 'a'.repeat(32) });
    answer = { status: 'delivered', code: 200, reason: null };
    const expiresAt = new Date('2030-01-01T00:00:00Z');
    expect(
      await tenant.central.sendPush('rly_' + 'a'.repeat(32), {
        id: '7d0c3f4e-0b1a-4c2d-9e8f-1a2b3c4d5e6f',
        action: 'show',
        sealed: new Uint8Array([1, 2, 3, 250]),
        collapseId: 'note-1',
        level: 'time-sensitive',
        fallback: 'Something needs you',
        expiresAt,
      }),
    ).toEqual({ status: 'delivered', code: 200, reason: null });
    await tenant.central.forgetDevice('rly_' + 'a'.repeat(32));
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /relay/v1/devices',
      'POST /relay/v1/send',
      `DELETE /relay/v1/devices/rly_${'a'.repeat(32)}`,
    ]);
    for (const call of calls) {
      expect(call.headers.get('authorization')).toBe('Bearer emb_live_test');
      expect(call.headers.get('signature-input')).toContain('keyid="acme#');
    }
    expect(await calls[0]!.json()).toEqual({
      platform: 'apns',
      app_id: 'ai.embassys.app',
      environment: 'production',
      token: 'ab'.repeat(32),
    });
    expect(await calls[1]!.json()).toEqual({
      handle: 'rly_' + 'a'.repeat(32),
      message: {
        id: '7d0c3f4e-0b1a-4c2d-9e8f-1a2b3c4d5e6f',
        action: 'show',
        sealed: 'AQID-g',
        collapse_id: 'note-1',
        level: 'time-sensitive',
        fallback: 'Something needs you',
        expires_at: expiresAt.toISOString(),
      },
    });
  });
});

describe('Embassy’s releases at central (D147)', () => {
  test('reads the latest and the minimum, unsigned, keeps them for an hour, and drops what isn’t a version', async () => {
    const { tenant, calls } = await federation(() =>
      Response.json({ latest: '0.9.0', minimum: 'not a version' }),
    );
    expect(await tenant.central.versions()).toEqual({ latest: '0.9.0', minimum: null });
    expect(await tenant.central.versions()).toEqual({ latest: '0.9.0', minimum: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://central.example/v1/versions');
    expect(calls[0]!.headers.get('signature-input')).toBeNull();
  });
});
