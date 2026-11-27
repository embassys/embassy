/**
 * Picks who sends this server's email (D15): the self-hoster's own provider
 * when they set one up, otherwise Embassys central's email API when the server
 * is federated and holds its owner's API key,
 * otherwise nobody, and the pages show the links to share by hand.
 */
import type { Federation } from '@embassys/central';
import {
  createMailSender,
  MailError,
  mailLinks,
  resend,
  type MailFetch,
  type MailProvider,
  type MailSender,
} from '@embassys/mail';
import type { ServerSettings } from './settings.ts';

/** The providers a self-hoster can choose; add one here to offer it. */
export const MAIL_PROVIDERS: readonly MailProvider[] = [resend];

export function chooseMailSender(
  config: Pick<ServerSettings, 'mail' | 'publicUrl' | 'federation'>,
  options: { serverName: string; federation: Federation | null; fetch: MailFetch },
): MailSender | null {
  if (config.mail)
    return createMailSender(MAIL_PROVIDERS, config.mail, {
      serverName: options.serverName,
      fetch: options.fetch,
    });
  const { federation } = options;
  // Central's email API refuses a call without the owner's API key.
  if (!federation || !config.federation?.apiKey) return null;
  return {
    via: 'central',
    async send(mail) {
      // Central refuses links off this server too; checking here keeps a bug from reaching it.
      // The app store pages of a request to a guest are no link of the server's.
      if (mailLinks(mail).some((link) => !link.startsWith(`${config.publicUrl}/`)))
        throw new MailError('Central only sends links on this server’s public URL');
      await federation.central.sendMail(mail);
    },
  };
}
