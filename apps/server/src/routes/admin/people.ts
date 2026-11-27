/**
 * The people on the server, for the admin (D31): invites, roles, reset links,
 * approving someone waiting (D146, D162) and removing.
 */
import type { AdminResult } from '@embassys/contracts';
import { randomToken } from '@embassys/connector-sdk';
import { parseId, type Role } from '@embassys/storage';
import * as z from 'zod';
import { adminError, adminForm } from '../../errors.ts';
import { tokenHash } from '../../hashing.ts';
import { messageOf } from '../../log.ts';
import { removeAccount } from '../../people.ts';
import { userOf } from '../../principal.ts';
import type { RouteModule } from '../../services.ts';

/** How long an invite link works: a day (D225). */
const INVITE_HOURS = 24;

export const peopleAdminRoutes: RouteModule = (app, s) => {
  const { auth, storage, connections, mail, value, log } = s;

  app.post('/v1/admin/invites', async (c) => {
    const user = userOf(c);
    const form = await adminForm(c, 'email', 'role');
    const email = z.email().safeParse(form.email.toLowerCase());
    const role: Role = form.role === 'admin' ? 'admin' : 'member';
    if (!email.success) throw adminError(400, 'Enter a valid email address.');
    if (await auth.accounts.byEmail(email.data))
      throw adminError(409, `${email.data} already has an account.`);
    const token = randomToken();
    const now = new Date();
    await storage.system.invites.add(
      {
        email: email.data,
        role,
        tokenHash: await tokenHash(token),
        invitedBy: user.userId,
        expiresAt: new Date(now.getTime() + INVITE_HOURS * 3_600_000),
      },
      now,
    );
    const url = s.links.invite(token);
    let label = `Invite link for ${email.data}. Send it to them yourself.`;
    if (mail) {
      try {
        await mail.send({ kind: 'invite', to: email.data, url, invitedBy: user.name });
        label = `Invite emailed to ${email.data}. You can also send them this link.`;
      } catch (failure) {
        log.error('invite.not_sent', { message: messageOf(failure) });
        label = `The email to ${email.data} could not be sent. Send them this link yourself.`;
      }
    }
    return c.json({ link: { label, url } } satisfies AdminResult);
  });

  app.post('/v1/admin/invites/:id/delete', async (c) => {
    const id = parseId('invite', c.req.param('id'));
    if (id) await storage.system.invites.remove(id);
    return c.json({ notice: 'Invite cancelled.' } satisfies AdminResult);
  });

  app.post('/v1/admin/people/:id/role', async (c) => {
    const user = userOf(c);
    const id = parseId('user', c.req.param('id'));
    if (id === user.userId) throw adminError(400, 'Ask another admin to change your role.');
    const person = id ? await auth.accounts.find(id) : null;
    if (!person) throw adminError(404, 'That person is gone.');
    const role: Role = (await adminForm(c, 'role')).role === 'admin' ? 'admin' : 'member';
    await auth.accounts.setRole(person.id, role);
    return c.json({
      notice: `${person.email} is now ${role === 'admin' ? 'an admin' : 'a member'}.`,
    } satisfies AdminResult);
  });

  app.post('/v1/admin/people/:id/reset-link', async (c) => {
    const id = parseId('user', c.req.param('id'));
    const person = id ? await auth.accounts.find(id) : null;
    if (!person) throw adminError(404, 'That person is gone.');
    if (!value.passwordSignIn)
      throw adminError(409, 'Password sign-in is off, so a password would not work.');
    const link = await auth.accounts.passwordResetLink(person.id);
    return c.json({
      link: {
        label: `Password reset link for ${person.email}, valid for 24 hours. Send it to them yourself.`,
        url: link.url,
      },
    } satisfies AdminResult);
  });

  // Someone who lost their phone and their backup codes signs in with one step again (D192).
  app.post('/v1/admin/people/:id/two-step-off', async (c) => {
    const user = userOf(c);
    const id = parseId('user', c.req.param('id'));
    if (id === user.userId)
      throw adminError(400, 'Turn off your own two-step sign-in on your account page.');
    const person = id ? await auth.accounts.find(id) : null;
    if (!person) throw adminError(404, 'That person is gone.');
    if (!(await auth.accounts.turnOffTwoStep(person.id)))
      throw adminError(409, `${person.email} doesn’t have two-step sign-in on.`);
    return c.json({
      notice: `Two-step sign-in is off for ${person.email}, and they’re signed out everywhere. They can turn it on again from their account page.`,
    } satisfies AdminResult);
  });

  // Approving lets someone waiting or declined in; declining keeps someone waiting out.
  app.post('/v1/admin/people/:id/:decision{approve|decline}', async (c) => {
    const id = parseId('user', c.req.param('id'));
    const person = id ? await auth.accounts.find(id) : null;
    if (!person) throw adminError(404, 'That person is gone.');
    const approve = c.req.param('decision') === 'approve';
    if (approve ? !person.approval : person.approval !== 'pending')
      throw adminError(409, `${person.email} isn’t waiting for approval.`);
    await storage.accounts.setApproval(person.id, approve ? null : 'declined');
    return c.json({
      notice: approve ? `${person.email} can sign in now.` : `${person.email} was declined.`,
    } satisfies AdminResult);
  });

  app.post('/v1/admin/people/:id/delete', async (c) => {
    const user = userOf(c);
    const id = parseId('user', c.req.param('id'));
    if (id === user.userId) throw adminError(400, 'Ask another admin to remove you.');
    const person = id ? await auth.accounts.find(id) : null;
    if (!person) return c.json({ notice: 'That person is gone.' } satisfies AdminResult);
    await removeAccount(auth, storage, connections, person);
    return c.json({ notice: `${person.email} was removed.` } satisfies AdminResult);
  });
};
