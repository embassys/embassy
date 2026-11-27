import { createFederation, generatePrivateText, loadPrivate } from '@embassys/central';
import { RESEND_ENDPOINT } from '@embassys/mail';
import { describe, expect, test } from 'vite-plus/test';
import { chooseMailSender } from '../src/mail.ts';

const BASE = 'https://acme.example';
const noMail = { publicUrl: BASE, mail: null, federation: null };
const federated = {
  publicUrl: BASE,
  mail: null,
  federation: {
    name: 'acme',
    signingKey: 'unused here',
    apiKey: 'emb_live_test',
    acceptsExternal: false,
    signupApproval: 'auto' as const,
  },
};
const invite = {
  kind: 'invite' as const,
  to: 'friend@example.com',
  url: `${BASE}/invite/abc`,
  invitedBy: 'Ben',
};

function outbound() {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (input: string | URL | Request) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Response.json({ id: 'm1', status: 'sent' });
    },
  };
}

async function federation(fetch: ReturnType<typeof outbound>['fetch']) {
  return createFederation('embassys-tenant/1', {
    identity: {
      name: 'acme',
      displayName: 'Acme',
      publicUrl: BASE,
      signingKey: await loadPrivate(await generatePrivateText()),
      previousPublicKeys: [],
      acceptsExternal: false,
      softwareVersion: null,
      mcpUrl: `${BASE}/mcp`,
      features: [],
    },
    centralUrl: 'https://central.example',
    nonces: { remember: async () => true },
    fetch,
  });
}

describe('who sends email', () => {
  test('the self-hoster’s Resend account, when set up', async () => {
    const config = {
      publicUrl: BASE,
      mail: { provider: 'resend', settings: { apiKey: 're_test', from: 'auth@acme.example' } },
      federation: null,
    };
    const out = outbound();
    const sender = chooseMailSender(config, {
      serverName: 'Acme',
      federation: await federation(out.fetch),
      fetch: out.fetch,
    });
    expect(sender?.via).toBe('resend');
    await sender!.send(invite);
    expect(out.urls).toEqual([RESEND_ENDPOINT]);
  });

  test('otherwise central’s email API, for a federated server with its owner’s API key', async () => {
    const out = outbound();
    const sender = chooseMailSender(federated, {
      serverName: 'Acme',
      federation: await federation(out.fetch),
      fetch: out.fetch,
    });
    expect(sender?.via).toBe('central');
    await sender!.send(invite);
    expect(out.urls).toEqual(['https://central.example/v1/email/send']);
    await expect(
      sender!.send({ ...invite, url: 'https://elsewhere.example/invite/abc' }),
    ).rejects.toThrowError('public URL');
    expect(out.urls).toHaveLength(1);
    // Each link of a request to a guest, not only the one it opens.
    const guest = {
      kind: 'guest_request' as const,
      to: 'guest@example.com',
      url: `${BASE}/api/auth/first-sign-in?token=t`,
      askerName: 'Max',
      askerEmail: 'max@example.com',
      kindLabel: 'see your calendar',
      declineUrl: `${BASE}/requests/r1/decline?t=d`,
      unsubscribeUrl: 'https://elsewhere.example/unsubscribe?t=u',
    };
    await expect(sender!.send(guest)).rejects.toThrowError('public URL');
    await sender!.send({ ...guest, unsubscribeUrl: `${BASE}/unsubscribe?t=u` });
    expect(out.urls).toHaveLength(2);
  });

  test('not central without the API key, which its email API requires', async () => {
    const out = outbound();
    const sender = chooseMailSender(
      { ...federated, federation: { ...federated.federation, apiKey: null } },
      { serverName: 'Acme', federation: await federation(out.fetch), fetch: out.fetch },
    );
    expect(sender).toBeNull();
  });

  test('otherwise nobody', () => {
    const out = outbound();
    expect(
      chooseMailSender(noMail, {
        serverName: 'Acme',
        federation: null,
        fetch: out.fetch,
      }),
    ).toBeNull();
  });

  test('a Resend account needs a sender address', () => {
    const out = outbound();
    expect(() =>
      chooseMailSender(
        {
          publicUrl: BASE,
          mail: { provider: 'resend', settings: { apiKey: 're_test' } },
          federation: null,
        },
        { serverName: 'Acme', federation: null, fetch: out.fetch },
      ),
    ).toThrowError('from');
  });
});
