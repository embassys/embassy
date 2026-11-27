/**
 * Getting in without an account yet: setup with the deploy secret (the first
 * account is the admin), the admin's way back in with it, and accepting an
 * invite (D31). The pages are the app's; these answer its forms in the client
 * API's error envelope, with the message the page shows. Setup and recovery are
 * same-origin only (`csrf` in `../app.ts`).
 */
import {
  AccountError,
  passwordProblem,
  SOCIAL_LABELS,
  SOCIAL_PROVIDERS,
  USERNAME_PATTERN,
} from '@embassys/auth';
import { idOf } from '@embassys/storage';
import type { Context } from 'hono';
import * as z from 'zod';
import { firstIssue, pageError, parseForm } from '../errors.ts';
import { tokenHash } from '../hashing.ts';
import type { RouteModule, EmbassyBase } from '../services.ts';
import { initialSettings, publicUrl as publicUrlSchema, type LoadedSettings } from '../settings.ts';

const setupBody = z.object({
  secret: z.string(),
  publicUrl: z.string(),
  /** The server's name, shown in the header and on sign-in; its host when left out. */
  serverName: z.string().trim().min(1, 'Name your server.').max(80).optional(),
  name: z.string().trim().min(1, 'Enter your name.').max(80),
  /** The admin's username, chosen here so no second screen asks for it. */
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(USERNAME_PATTERN, 'A username is 3 to 30 lowercase letters, digits or _.')
    .optional(),
  email: z.email('Enter a valid email address.'),
  password: z.string(),
});
const recoverBody = z.object({ secret: z.string(), email: z.string() });
const acceptBody = z.object({
  token: z.string().min(1),
  name: z.string().trim().min(1, 'Enter your name.').max(80),
  password: z.string(),
});

/**
 * The setup form: checks the deploy secret, stores the first settings and
 * creates the first account as admin. Also serves a server whose settings
 * exist without an admin (a setup that stopped half-way), and the server
 * before setup.
 */
export async function setup(
  base: EmbassyBase,
  c: Context,
  current: LoadedSettings | null,
): Promise<Response> {
  const { headless, keyring, settings, runtime } = base;
  if (headless) throw pageError(404, 'This server is set up by its deployment.');
  const input = await parseForm(c, setupBody);
  if (!(await keyring.isSecret(input.secret)))
    throw pageError(403, 'That is not this server’s deploy secret.');
  const url = publicUrlSchema.safeParse(input.publicUrl);
  if (!url.success) throw pageError(400, `The address ${firstIssue(url.error)}.`);
  // Sign-in only works on the address the server knows, so it must be the one in use.
  if (c.req.header('origin') !== url.data)
    throw pageError(400, `Open the setup page at ${url.data} to set it up there.`);
  const weak =
    passwordProblem(input.password) ??
    (await base.options.security?.checkPassword?.(input.password)) ??
    null;
  if (weak) throw pageError(400, weak);

  const named = input.serverName ? { serverName: input.serverName } : {};
  if (current === null) {
    await settings.create({ ...initialSettings(url.data), ...named });
  } else if (current.settings.publicUrl !== url.data || input.serverName) {
    await settings.update(current, (value) => ({ ...value, publicUrl: url.data, ...named }));
  }
  const raw = await settings.raw();
  if (raw === null) throw new Error('settings were not stored');
  const server = (await runtime.server(raw))!;
  if ((await server.auth.accounts.countAdmins()) > 0)
    throw pageError(409, 'This server is already set up. Sign in instead.');
  // Nobody has an account yet, so this asks only whether the name may be chosen at all.
  const nobody = idOf('user', crypto.randomUUID());
  if (input.username && !(await server.auth.accounts.usernameAvailable(nobody, input.username)))
    throw pageError(400, 'That username is unavailable. Choose another.');
  try {
    const admin = await server.auth.accounts.createWithPassword({
      email: input.email,
      name: input.name,
      password: input.password,
      role: 'admin',
    });
    if (input.username)
      await server.auth.accounts.updateProfile(admin.id, { username: input.username });
  } catch (failure) {
    if (failure instanceof AccountError) throw pageError(400, failure.message);
    throw failure;
  }
  return c.json({ ok: true });
}

export const setupRoutes: RouteModule = (app, s) => {
  const { auth, storage, keyring, value, settings, loaded, oidc, social } = s;

  // Setup, while no admin exists yet; the page is the app's (/app/setup).
  app.post('/setup', (c) => setup(s, c, loaded));

  app.post('/recover', async (c) => {
    const body = await parseForm(c, recoverBody);
    if (!(await keyring.isSecret(body.secret)))
      throw pageError(403, 'That is not this server’s deploy secret.');
    const account = await auth.accounts.byEmail(body.email);
    if (!account || account.role !== 'admin')
      throw pageError(404, 'No admin has that email address.');
    // The way back in when the sign-in provider fails: passwords work again.
    if (!value.passwordSignIn)
      await settings.update(loaded, (current) => ({ ...current, passwordSignIn: true }));
    const link = await auth.accounts.passwordResetLink(account.id, 15 * 60);
    return c.json({ url: link.url }, 200, { 'cache-control': 'no-store' });
  });

  // An invitation, for the page that accepts it.
  app.get('/app/api/invites/:token', async (c) => {
    const invite = await storage.system.invites.find(
      await tokenHash(c.req.param('token')),
      new Date(),
    );
    if (!invite)
      throw pageError(404, 'This invitation has expired or was used already. Ask for a new one.');
    const sender = invite.invitedBy ? await auth.accounts.find(invite.invitedBy) : null;
    return c.json(
      {
        email: invite.email,
        server_name: value.serverName,
        invited_by: sender?.name ?? null,
        // Signing in with the provider as this address makes the invited account too.
        oidc: oidc ? { label: oidc.settings.label } : null,
        providers: SOCIAL_PROVIDERS.flatMap((id) =>
          social[id] ? [{ id, label: SOCIAL_LABELS[id] }] : [],
        ),
        password: value.passwordSignIn,
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  app.post('/v1/invites/accept', async (c) => {
    if (!value.passwordSignIn)
      throw pageError(
        403,
        `Password sign-in is off. Continue with ${value.oidc?.label ?? (social.google ? 'Google' : social.apple ? 'Apple' : 'the sign-in provider')} as the invited address instead.`,
        'password_sign_in_off',
      );
    const body = await parseForm(c, acceptBody);
    const weak =
      passwordProblem(body.password) ??
      (await s.options.security?.checkPassword?.(body.password)) ??
      null;
    if (weak) throw pageError(400, weak);
    const hash = await tokenHash(body.token);
    const pending = await storage.system.invites.find(hash, new Date());
    if (!pending) throw pageError(410, 'This invitation has expired or was used already.');
    if (await auth.accounts.byEmail(pending.email))
      throw pageError(409, 'An account with this email address already exists. Sign in instead.');
    // Taken before the account is made, so one link makes one account.
    const invite = await storage.system.invites.take(hash, new Date());
    if (!invite) throw pageError(410, 'This invitation has expired or was used already.');
    // Waits for the owner's approval on central's portal when they chose so (D146).
    const held = value.federation?.signupApproval === 'manual';
    await auth.accounts.createWithPassword({
      email: invite.email,
      name: body.name,
      password: body.password,
      role: invite.role,
      ...(held ? { approval: 'pending' as const } : {}),
    });
    return c.json({ email: invite.email, ...(held ? { approval: 'pending' } : {}) });
  });
};
