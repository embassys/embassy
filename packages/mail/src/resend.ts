/** Resend (https://resend.com/docs/api-reference/emails/send-email). */
import * as z from 'zod';
import { MailError, mailHeaders, render } from './mail.ts';
import { defineMailProvider } from './provider.ts';

export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export const resend = defineMailProvider({
  id: 'resend',
  label: 'Resend',
  settings: z.object({
    apiKey: z.string().min(1).describe('API key from resend.com, with permission to send'),
    from: z
      .string()
      .min(3)
      .describe('Sender on a domain verified in Resend, for example "Acme <auth@acme.example>"'),
  }),
  create(settings, context) {
    return {
      via: 'resend',
      async send(mail) {
        const { subject, text } = render(mail, context.serverName);
        // A request to a guest carries RFC 8058's one-click unsubscribe.
        const headers = mailHeaders(mail);
        const response = await context.fetch(RESEND_ENDPOINT, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${settings.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            from: settings.from,
            to: [mail.to],
            subject,
            text,
            ...(Object.keys(headers).length ? { headers } : {}),
          }),
        });
        if (!response.ok) {
          // Resend's error body names the problem (unverified domain, bad key) and never
          // echoes the key, so it is safe to log.
          const detail = await response.text().catch(() => '');
          throw new MailError(
            `Resend refused the message: ${response.status} ${detail.slice(0, 200)}`,
            response.status,
          );
        }
      },
    };
  },
});
