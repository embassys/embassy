/** The admin's email provider (D15), sign-in links and codes by email, and sign-up by email (D191). */
import { createMailSender, MailError } from '@embassys/mail';
import { adminError, adminForm } from '../../errors.ts';
import { MAIL_PROVIDERS } from '../../mail.ts';
import type { RouteModule } from '../../services.ts';
import { saveSettings } from './shared.ts';

export const emailAdminRoutes: RouteModule = (app, s) => {
  const { value, mail, ports } = s;
  const save = saveSettings.bind(null, s);

  app.post('/v1/admin/mail', async (c) => {
    const form = await adminForm(c, 'apiKey', 'from');
    // An empty key keeps the saved one.
    const saved = value.mail?.provider === 'resend' ? value.mail.settings.apiKey : undefined;
    const choice = {
      provider: 'resend',
      settings: {
        apiKey: form.apiKey || (typeof saved === 'string' ? saved : ''),
        from: form.from,
      },
    };
    try {
      createMailSender(MAIL_PROVIDERS, choice, {
        serverName: value.serverName,
        fetch: ports.fetch,
      });
    } catch (failure) {
      if (failure instanceof MailError) throw adminError(400, failure.message);
      throw failure;
    }
    return save(c, (current) => ({ ...current, mail: choice }), 'Email settings saved.');
  });

  app.post('/v1/admin/mail/delete', async (c) =>
    save(c, (current) => ({ ...current, mail: null }), 'Email provider removed.'),
  );

  app.post('/v1/admin/sign-in-links/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    if (on && !mail) throw adminError(400, 'Sign-in links go by email: set up email first.');
    return save(
      c,
      (current) => ({ ...current, signInLinks: on }),
      on
        ? 'People can now ask for a sign-in link by email.'
        : 'Sign-in links are off. People sign in with their password.',
    );
  });

  app.post('/v1/admin/email-codes/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    if (on && !mail) throw adminError(400, 'Codes go by email: set up email first.');
    return save(
      c,
      (current) => ({ ...current, emailCodes: on }),
      on
        ? 'People can now sign in with a code sent to their email.'
        : 'Sign-in codes by email are off.',
    );
  });

  app.post('/v1/admin/email-sign-up/:change{open|invite}', async (c) => {
    const open = c.req.param('change') === 'open';
    if (open && !mail)
      throw adminError(400, 'Signing up needs email to confirm addresses: set up email first.');
    return save(
      c,
      (current) => ({ ...current, emailSignUp: open ? 'open' : 'invite' }),
      open
        ? 'Anyone can now create an account with their email address.'
        : 'Only invited people can create an account now.',
    );
  });
};
