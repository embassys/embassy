/**
 * A mail provider the self-hoster can choose instead of Embassys central.
 *
 * Adding one means one `defineMailProvider` call: an id, the settings it needs
 * as a Zod object (each field `.describe`d, so the admin page can show a form
 * for it) and a `create` that returns a `MailSender`. Providers call their
 * service over plain `fetch`, so they run on every host without an SDK. The
 * server lists the providers it offers; nothing else names one.
 */
import * as z from 'zod';
import { MailError, type MailSender } from './mail.ts';

export type MailFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface MailContext {
  /** The server's name, shown in every message. */
  serverName: string;
  fetch: MailFetch;
}

export interface MailProvider<Settings extends z.ZodObject = z.ZodObject> {
  /** Stable id, stored with the chosen settings: `resend`. */
  id: string;
  label: string;
  settings: Settings;
  create(settings: z.output<Settings>, context: MailContext): MailSender;
}

export function defineMailProvider<Settings extends z.ZodObject>(
  provider: MailProvider<Settings>,
): MailProvider<Settings> {
  return provider;
}

/** What the self-hoster chose: a provider id and its settings, not yet checked. */
export interface MailChoice {
  provider: string;
  settings: Record<string, unknown>;
}

/** The sender for `choice`; throws `MailError` naming every problem with it. */
export function createMailSender(
  providers: readonly MailProvider[],
  choice: MailChoice,
  context: MailContext,
): MailSender {
  const provider = providers.find((candidate) => candidate.id === choice.provider);
  if (!provider) {
    const known = providers.map((candidate) => candidate.id).join(', ') || 'none';
    throw new MailError(`Unknown mail provider "${choice.provider}" (offered: ${known})`);
  }
  const parsed = provider.settings.safeParse(choice.settings);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`);
    throw new MailError(`${provider.label} settings: ${problems.join('; ')}`);
  }
  return provider.create(parsed.data, context);
}
