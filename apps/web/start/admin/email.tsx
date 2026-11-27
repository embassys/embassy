import type { AdminData } from '@embassys/contracts';
import { useState, type FormEvent } from 'react';
import { FormError, Tile } from '../../app/ui/bits';
import { Confirm, field, Section, Switch, useAdminAction } from './shared';

/** Who sends email: nobody, the server's central (Embassys central) or the admin's own Resend account. */
export function Email({ data }: { data: AdminData }) {
  const save = useAdminAction();
  const [stopping, setStopping] = useState(false);
  const own = data.mailVia !== null && data.mailVia !== 'central';
  const status =
    data.mailVia === null
      ? 'Nobody sends email yet: copy invite and reset links and hand them over yourself, or add a Resend account.'
      : data.mailVia === 'central'
        ? `Email goes through ${data.centralName ?? 'its'} central. It can see the links it sends.`
        : `Email goes through your ${data.mailVia} account${data.mailFrom ? ` as ${data.mailFrom}` : ''}.`;
  const saved = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void save
      .run('/v1/admin/mail', { apiKey: field(form, 'apiKey'), from: field(form, 'from') })
      .then((done) => done && form.reset());
  };
  return (
    <Section id="email" title="Email">
      <p className="note">{status}</p>
      <form className="pane form account" aria-label="Email" onSubmit={saved}>
        <label className="fld">
          <span>Resend API key</span>
          <input
            name="apiKey"
            type="password"
            autoComplete="off"
            placeholder={own ? 'Saved; type to replace it' : ''}
            required={!own}
          />
        </label>
        <label className="fld">
          <span>Send as</span>
          <input
            name="from"
            required
            placeholder="Embassy <auth@your-domain.example>"
            defaultValue={data.mailFrom ?? ''}
          />
        </label>
        <FormError error={save.error} />
        <div className="acts-row">
          <button type="submit" className="b primary" disabled={save.busy}>
            {own ? 'Save' : 'Use my Resend account'}
          </button>
          {own && (
            <button type="button" className="b" onClick={() => setStopping(true)}>
              Stop using it
            </button>
          )}
        </div>
      </form>
      {data.mailVia !== null && (
        <SignInByEmail
          links={data.signInLinks}
          codes={data.emailCodes}
          signUp={data.emailSignUp === 'open'}
          passwords={data.signIn.password}
        />
      )}
      {stopping && (
        <Confirm
          title="Stop sending email through Resend?"
          text="Invite and reset links are then only shown here, for you to hand over."
          action="Stop using it"
          path="/v1/admin/mail/delete"
          onClose={() => setStopping(false)}
        />
      )}
    </Section>
  );
}

/** One switch on the email section: what it turns on, and what that means now. */
function EmailSwitch({
  icon,
  title,
  line,
  on,
  path,
}: {
  icon: string;
  title: string;
  line: string;
  on: boolean;
  /** The admin API's path, with the switch's new state after it. */
  path: (next: boolean) => string;
}) {
  const change = useAdminAction();
  return (
    <>
      <article className="srow xrow acrow">
        <Tile icon={icon} className="av tile-av" />
        <div className="t">
          <div className="nm ac-name">
            <h3 className="ct">{title}</h3>
          </div>
          <span className="ac-line">{line}</span>
        </div>
        <span className="xf">
          <Switch
            label={title}
            on={on}
            disabled={change.busy}
            onChange={(next) => void change.run(path(next))}
          />
        </span>
      </article>
      {change.error && <FormError error={change.error} />}
    </>
  );
}

/**
 * Signing in and signing up by email (D191), which need someone to send
 * email: links, codes, and whether anyone may make an account.
 */
function SignInByEmail({
  links,
  codes,
  signUp,
  passwords,
}: {
  links: boolean;
  codes: boolean;
  signUp: boolean;
  passwords: boolean;
}) {
  const ways = [codes ? 'a code by email' : null, passwords ? 'a password' : null].filter(Boolean);
  return (
    <div className="slist">
      <EmailSwitch
        icon="link"
        title="Sign-in links by email"
        line={
          links
            ? 'People can ask for a link on the sign-in page instead of typing their password. It works once, for 10 minutes.'
            : 'Off: people sign in with their password.'
        }
        on={links}
        path={(next) => `/v1/admin/sign-in-links/${next ? 'on' : 'off'}`}
      />
      <EmailSwitch
        icon="mail"
        title="Sign-in codes by email"
        line={
          codes
            ? 'People can sign in with a code sent to their email, and reset a forgotten password with one.'
            : 'Off.'
        }
        on={codes}
        path={(next) => `/v1/admin/email-codes/${next ? 'on' : 'off'}`}
      />
      <EmailSwitch
        icon="person"
        title="Anyone can create an account"
        line={
          !signUp
            ? 'Off: only people you invite get an account.'
            : ways.length
              ? `Anyone can create an account with ${ways.join(' or ')}, once a code confirms their address.`
              : 'Turn on sign-in codes or passwords for people to create an account.'
        }
        on={signUp}
        path={(next) => `/v1/admin/email-sign-up/${next ? 'open' : 'invite'}`}
      />
    </div>
  );
}
