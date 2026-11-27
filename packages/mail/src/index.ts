/**
 * The email a server sends: invites, sign-in links, password resets and
 * requests, to account holders and to guests.
 *
 * Everything that sends mail depends on `MailSender` only. The server picks
 * the sender: a provider the self-hoster set up (`resend`, see `./provider.ts`
 * for adding others), otherwise Embassys central (`CentralClient.sendMail` in
 * `@embassys/central`), otherwise none, and the admin shares links by hand.
 */
export {
  MAIL_KINDS,
  settingsChanges,
  MailError,
  MemoryMail,
  mailHeaders,
  mailLinks,
  render,
  type Mail,
  type MailKind,
  type MailSender,
  type RenderedMail,
} from './mail.ts';
export {
  createMailSender,
  defineMailProvider,
  type MailChoice,
  type MailContext,
  type MailFetch,
  type MailProvider,
} from './provider.ts';
export { RESEND_ENDPOINT, resend } from './resend.ts';
