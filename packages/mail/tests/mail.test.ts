import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import vectors from './vectors.json' with { type: 'json' };
import {
  createMailSender,
  defineMailProvider,
  MAIL_KINDS,
  MailError,
  mailHeaders,
  mailLinks,
  MemoryMail,
  render,
  RESEND_ENDPOINT,
  resend,
  type Mail,
  type MailFetch,
} from '../src/index.ts';

const reset: Mail = {
  kind: 'reset-password',
  to: 'owner@example.com',
  url: 'https://t.example/reset-password?token=abc',
};

const examples: Mail[] = [
  { kind: 'invite', to: 'friend@example.com', url: 'https://t.example/i/1', invitedBy: 'Ann' },
  { kind: 'verify-email', to: 'a@example.com', url: 'https://t.example/v' },
  reset,
  { kind: 'existing-account', to: 'a@example.com', url: 'https://t.example/login' },
  { kind: 'magic-link', to: 'a@example.com', url: 'https://t.example/api/auth/magic-link/verify' },
  {
    kind: 'sign-in-code',
    to: 'a@example.com',
    url: 'https://t.example/app/login',
    code: '7KQ4M2XA',
    purpose: 'sign-in',
  },
  {
    kind: 'request',
    to: 'owner@example.com',
    url: 'https://t.example/requests/1',
    requestedBy: 'Max',
    asks: 'wants to see your calendar events',
  },
  {
    kind: 'guest_request',
    to: 'guest@example.com',
    url: 'https://t.example/api/auth/first-sign-in?token=t',
    askerName: 'Max',
    askerEmail: 'max@example.com',
    kindLabel: 'see your calendar',
    declineUrl: 'https://t.example/requests/1/decline?t=d',
    unsubscribeUrl: 'https://t.example/unsubscribe?t=u',
  },
  {
    kind: 'settings_changed',
    to: 'admin@example.com',
    url: 'https://t.example/app/admin/server',
    acceptsExternal: true,
  },
];
const guest = examples[7] as Extract<Mail, { kind: 'guest_request' }>;

describe('render', () => {
  test('every kind names the server and carries its link on a line of its own', () => {
    expect(examples.map((mail) => mail.kind)).toEqual(MAIL_KINDS);
    for (const mail of examples) {
      const { subject, text } = render(mail, 'Acme');
      expect(subject.length).toBeGreaterThan(0);
      expect(text).toContain('Acme');
      expect(text).toContain(`\n${mail.url}\n`);
    }
  });

  test('matches the vectors Embassys central checks its own templates against', () => {
    for (const vector of vectors) {
      expect(render(vector.mail as Mail, 'Acme')).toEqual({
        subject: vector.subject,
        text: vector.text,
      });
    }
  });

  test('a request names who asks and what, nothing their assistant wrote', () => {
    expect(render(examples[6]!, 'Acme').subject).toBe(
      "Max's assistant wants to see your calendar events",
    );
  });

  test('a request to a guest names who asks by address, and links to decline and to stop', () => {
    const { subject, text } = render(guest, 'Acme');
    expect(subject).toBe('Max wants to see your calendar');
    expect(text).toContain('Max (max@example.com)');
    expect(text).toContain("You don't have an account on Acme");
    for (const link of mailLinks(guest)) expect(text).toContain(`\n${link}\n`);
    expect(text).not.toContain('get the app');
    const withApps = render(
      { ...guest, appStoreUrl: 'https://apps.example/i', playStoreUrl: 'https://apps.example/a' },
      'Acme',
    ).text;
    expect(withApps).toContain('iPhone: https://apps.example/i\nAndroid: https://apps.example/a\n');
  });

  test('only a request to a guest carries the one-click unsubscribe of RFC 8058', () => {
    expect(mailHeaders(guest)).toEqual({
      'List-Unsubscribe': '<https://t.example/unsubscribe?t=u>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(mailHeaders(examples[6]!)).toEqual({});
    expect(mailLinks(examples[6]!)).toEqual(['https://t.example/requests/1']);
  });

  test('an invite says who sent it', () => {
    expect(render(examples[0]!, 'Acme').subject).toBe('Ann invited you to Acme');
  });
});

function recorder() {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: MailFetch = async (url, init = {}) => {
    calls.push({ url, init });
    return Response.json({ id: 'm1' });
  };
  return { calls, fetch };
}

describe('resend', () => {
  test('posts the rendered message with the key as a bearer token', async () => {
    const { calls, fetch } = recorder();
    const sender = createMailSender(
      [resend],
      { provider: 'resend', settings: { apiKey: 're_test', from: 'Acme <auth@acme.example>' } },
      { serverName: 'Acme', fetch },
    );
    expect(sender.via).toBe('resend');
    await sender.send(reset);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(RESEND_ENDPOINT);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer re_test');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      from: 'Acme <auth@acme.example>',
      to: ['owner@example.com'],
      ...render(reset, 'Acme'),
    });
  });

  test('a request to a guest goes with its unsubscribe headers', async () => {
    const { calls, fetch } = recorder();
    const sender = createMailSender(
      [resend],
      { provider: 'resend', settings: { apiKey: 're_test', from: 'auth@acme.example' } },
      { serverName: 'Acme', fetch },
    );
    await sender.send(guest);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      from: 'auth@acme.example',
      to: ['guest@example.com'],
      ...render(guest, 'Acme'),
      headers: mailHeaders(guest),
    });
  });

  test('a refusal rejects with the status and Resend’s reason', async () => {
    const sender = createMailSender(
      [resend],
      { provider: 'resend', settings: { apiKey: 're_test', from: 'auth@acme.example' } },
      {
        serverName: 'Acme',
        fetch: async () =>
          Response.json(
            { statusCode: 403, message: 'The domain is not verified' },
            { status: 403 },
          ),
      },
    );
    const failure = await sender.send(reset).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MailError);
    expect(failure).toMatchObject({ status: 403 });
    expect((failure as Error).message).toContain('not verified');
  });
});

describe('createMailSender', () => {
  const context = { serverName: 'Acme', fetch: recorder().fetch };

  test('names every missing setting', () => {
    expect(() =>
      createMailSender([resend], { provider: 'resend', settings: {} }, context),
    ).toThrowError(/Resend settings: apiKey .*; from /);
  });

  test('refuses a provider the server does not offer', () => {
    expect(() =>
      createMailSender([resend], { provider: 'postmark', settings: {} }, context),
    ).toThrowError('Unknown mail provider "postmark" (offered: resend)');
  });

  test('a new provider plugs in with one definition', async () => {
    const outbox: string[] = [];
    const smoke = defineMailProvider({
      id: 'smoke',
      label: 'Smoke',
      settings: z.object({ prefix: z.string() }),
      create: (settings, { serverName }) => ({
        via: 'smoke',
        send: async (mail) => {
          outbox.push(`${settings.prefix} ${render(mail, serverName).subject}`);
        },
      }),
    });
    const sender = createMailSender(
      [resend, smoke],
      { provider: 'smoke', settings: { prefix: '>' } },
      context,
    );
    await sender.send(reset);
    expect(outbox).toEqual(['> Reset your password']);
  });
});

test('MemoryMail keeps the last message to an address', async () => {
  const mail = new MemoryMail();
  await mail.send(reset);
  await mail.send({ ...reset, url: 'https://t.example/reset-password?token=def' });
  expect(mail.last('owner@example.com')?.url).toBe('https://t.example/reset-password?token=def');
});
