/**
 * The email a server sends. There is a fixed set of kinds, each one short
 * message with one link, so nothing that sends mail takes free text. Every
 * sender renders them here, Embassys central's email API included, which
 * receives the rendered subject and text. `tests/vectors.json` pins the text.
 */

export type Mail =
  | {
      kind: 'invite';
      to: string;
      url: string;
      /** Who sent the invite, as they are known on the server. */
      invitedBy: string;
    }
  | { kind: 'verify-email'; to: string; url: string }
  | { kind: 'reset-password'; to: string; url: string }
  | { kind: 'existing-account'; to: string; url: string }
  /** A link that signs an existing account in, asked for on the sign-in page. */
  | { kind: 'magic-link'; to: string; url: string }
  /**
   * A code to type on the sign-in page (D191): to sign in, to confirm the
   * address of a new account, or to choose a new password. Its link is the
   * sign-in page, so the message still carries one link only.
   */
  | {
      kind: 'sign-in-code';
      to: string;
      url: string;
      /** Eight capital letters and digits (D226), such as `7KQ4M2XA`. */
      code: string;
      purpose: 'sign-in' | 'verify' | 'reset';
    }
  | {
      kind: 'request';
      to: string;
      url: string;
      /** The person whose assistant asks, as they are known on the server. */
      requestedBy: string;
      /** What they ask, from the connector: "wants to see your calendar events". */
      asks: string;
      /**
       * Who asks, as the server checked it, shown beside the name they chose:
       * the address they sign in with, or `bob@acme` for someone on another
       * server. Left out, the name only.
       */
      askerAddress?: string | undefined;
      /** Their server, when it is another one. */
      askerServer?: string | undefined;
    }
  /**
   * A request to a guest: someone with no account of their own here, whom the
   * server added for the address an assistant asked (D124). It says who asks
   * by name and verified address, and the kind of data only, never the
   * assistant's words, and carries a way to decline and to stop such emails
   * without signing in (D129).
   */
  | {
      kind: 'guest_request';
      to: string;
      /** The first sign-in link that opens the request (D72). */
      url: string;
      /** The person whose assistant asks, as they are known on the server. */
      askerName: string;
      /** Their verified address, so the guest can tell who it is. */
      askerEmail: string;
      /**
       * What they ask, as the words after "wants to", from the catalog:
       * "see your calendar". The kind of access only, never the assistant's words.
       */
      kindLabel: string;
      /** Declines this request without signing in. */
      declineUrl: string;
      /** Stops requests from this person, or from anyone on the server. */
      unsubscribeUrl: string;
      /** The phone apps, when the deployment names their store pages. */
      appStoreUrl?: string | undefined;
      playStoreUrl?: string | undefined;
    }
  /**
   * To each admin, when Embassys central changed the server's settings
   * (D149): what changed, in fixed words, and a link to the server's
   * settings, so a change nobody here made is seen without the phone app.
   */
  | {
      kind: 'settings_changed';
      to: string;
      /** The admin's Server page. */
      url: string;
      /** Left out when it did not change. */
      acceptsExternal?: boolean | undefined;
      signupApproval?: 'auto' | 'manual' | undefined;
    };

export type MailKind = Mail['kind'];

export const MAIL_KINDS: readonly MailKind[] = [
  'invite',
  'verify-email',
  'reset-password',
  'existing-account',
  'magic-link',
  'sign-in-code',
  'request',
  'guest_request',
  'settings_changed',
];

export interface RenderedMail {
  subject: string;
  /** Plain text only, with the link on a line of its own so mail clients keep it whole. */
  text: string;
}

/** The message for `mail`, naming the server (`serverName`) it comes from. */
export function render(mail: Mail, serverName: string): RenderedMail {
  switch (mail.kind) {
    case 'invite':
      return {
        subject: `${mail.invitedBy} invited you to ${serverName}`,
        text: `${mail.invitedBy} invited you to ${serverName}, where your AI assistants can ask for access to your calendar and other accounts, and you decide what they get.

Open this link to create your account:

${mail.url}

The link works once. If you don't know ${mail.invitedBy}, ignore this email.
`,
      };
    case 'verify-email':
      return {
        subject: 'Confirm your email address',
        text: `Open this link to confirm your email address and finish creating your account on ${serverName}:

${mail.url}

The link works once and expires in one hour. If you did not create an account, ignore this email.
`,
      };
    case 'reset-password':
      return {
        subject: 'Reset your password',
        text: `Someone asked to reset the password of your account on ${serverName}. Open this link to choose a new one:

${mail.url}

The link works once and expires in one hour. Setting a new password signs out every other device. If you did not ask for this, ignore this email; your password stays the same.
`,
      };
    case 'existing-account':
      return {
        subject: 'You already have an account',
        text: `Someone tried to create an account on ${serverName} with this email address, but it already has one. Sign in here, or use "Forgot password?" on that page:

${mail.url}

If this was not you, ignore this email; nothing changed.
`,
      };
    case 'magic-link':
      return {
        subject: `Sign in to ${serverName}`,
        text: `Open this link to sign in to ${serverName}:

${mail.url}

The link works once and expires soon. If you did not ask to sign in, ignore this email.
`,
      };
    case 'sign-in-code': {
      const what = {
        'sign-in': `sign in to ${serverName}`,
        verify: `confirm your email address and finish creating your account on ${serverName}`,
        reset: `choose a new password for your account on ${serverName}`,
      }[mail.purpose];
      return {
        subject: `${mail.code} is your code for ${serverName}`,
        text: `Enter this code to ${what}:

${mail.code}

It works once and expires in 10 minutes. Enter it on the page that asked for it, or here:

${mail.url}

If you did not ask for it, ignore this email; nothing changes.
`,
      };
    }
    case 'request': {
      // Names the person and the kind of access only, never the purpose or the
      // inputs, which their assistant wrote, so an inbox is no phishing channel.
      // The name is theirs to choose; the address beside it is checked.
      const checked = mail.askerAddress ? ` (${mail.askerAddress})` : '';
      const who = !mail.askerAddress
        ? ''
        : mail.askerServer
          ? `${mail.requestedBy} is ${mail.askerAddress}, from another server (${mail.askerServer}). The name is theirs to choose; the address is checked.\n\n`
          : `${mail.requestedBy} signs in to ${serverName} as ${mail.askerAddress}.\n\n`;
      return {
        subject: `${mail.requestedBy}'s assistant ${mail.asks}${checked}`,
        text: `${mail.requestedBy}'s assistant ${mail.asks} on ${serverName}.

${who}Open the request to see what they asked for, and approve or decline it:

${mail.url}

Nothing is shared until you approve. If you don't know ${mail.requestedBy}, decline it.
`,
      };
    }
    case 'guest_request': {
      // As a request, nothing their assistant wrote; and a guest never signed
      // up, so it says who asks by address and how to stop such emails.
      const apps = [
        mail.appStoreUrl ? `iPhone: ${mail.appStoreUrl}\n` : '',
        mail.playStoreUrl ? `Android: ${mail.playStoreUrl}\n` : '',
      ].join('');
      return {
        subject: `${mail.askerName} wants to ${mail.kindLabel}`,
        text: `${mail.askerName} (${mail.askerEmail}) uses an AI assistant on ${serverName}, and it wants to ${mail.kindLabel}.

You don't have an account on ${serverName}. Open the request to see what they asked for, and approve or decline it:

${mail.url}

Nothing is shared unless you approve. If you don't know ${mail.askerName}, decline it here, without signing in:

${mail.declineUrl}

To stop requests from ${mail.askerName}, or from anyone on ${serverName}:

${mail.unsubscribeUrl}
${apps ? `\nTo answer from your phone, get the app:\n${apps}` : ''}`,
      };
    }
    case 'settings_changed':
      return {
        subject: `${serverName}'s settings were changed from the Embassys portal`,
        text: `${serverName}'s settings were just changed from the Embassys portal: ${settingsChanges(mail).join(', and ')}.

If you or another admin did this, there is nothing to do. If nobody did, tell Embassys, and check the server's settings:

${mail.url}

Every admin of ${serverName} gets this email.
`,
      };
  }
}

/** What central changed, in the words the push and the web app use too: "people on other servers can ask people here". */
export function settingsChanges(change: {
  acceptsExternal?: boolean | undefined;
  signupApproval?: 'auto' | 'manual' | undefined;
}): string[] {
  const changed: string[] = [];
  if (change.acceptsExternal === true) changed.push('people on other servers can ask people here');
  if (change.acceptsExternal === false)
    changed.push('people on other servers can no longer ask people here');
  if (change.signupApproval === 'manual') changed.push('new people wait for approval');
  if (change.signupApproval === 'auto') changed.push('new people join without approval');
  return changed;
}

/**
 * Headers a message carries beside its text: for a request to a guest, the
 * one-click unsubscribe of RFC 8058 (`List-Unsubscribe` and
 * `List-Unsubscribe-Post`), which mail clients show as their own button.
 */
export function mailHeaders(mail: Mail): Record<string, string> {
  if (mail.kind !== 'guest_request') return {};
  return {
    'List-Unsubscribe': `<${mail.unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

/** Every link a message carries, for a sender that checks where they lead. */
export function mailLinks(mail: Mail): string[] {
  return mail.kind === 'guest_request'
    ? [mail.url, mail.declineUrl, mail.unsubscribeUrl]
    : [mail.url];
}

/** Sends a server's email. Everything that sends mail depends on this only. */
export interface MailSender {
  /** Which provider sends, for the admin page and the logs: `central`, `resend`, … */
  readonly via: string;
  /** Resolves once the provider accepted the message; rejects with `MailError` otherwise. */
  send(mail: Mail): Promise<void>;
}

export class MailError extends Error {
  /** The provider's HTTP status, when it answered. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'MailError';
    this.status = status;
  }
}

/** Keeps every message in memory, for tests. */
export class MemoryMail implements MailSender {
  readonly via = 'memory';
  readonly sent: Mail[] = [];

  async send(mail: Mail): Promise<void> {
    this.sent.push(mail);
  }

  /** The last message sent to `to`. */
  last(to: string): Mail | undefined {
    return this.sent.findLast((mail) => mail.to === to);
  }
}
