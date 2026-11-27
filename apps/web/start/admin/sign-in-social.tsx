/**
 * The admin's setup of sign-in with Google and with Apple (D190), on the
 * sign-in setup page: register the redirect URI with the provider, paste its
 * client here, choose who may join with it, then sign in with it once.
 */
import type { SignInSetup } from '@embassys/contracts';
import { useState, type FormEvent } from 'react';
import { useAction } from '../../app/data';
import { FormError, Notice } from '../../app/ui/bits';
import { follow, ProviderLogo } from '../signin';
import { Confirm, Copyable, field as input, useAdminAction } from './shared';

/** Signing in with the provider joins the admin's own account to it, and comes back here. */
function useLink(provider: 'google' | 'apple') {
  return useAction(() =>
    follow(
      '/link-social',
      {
        provider,
        callbackURL: `/app/admin/sign-in?linked=${provider}#${provider}`,
        errorCallbackURL: `/app/admin/sign-in#${provider}`,
      },
      '/app/admin/sign-in',
    ),
  );
}

function SignUpChoice({ label, value }: { label: string; value: string | undefined }) {
  return (
    <label className="fld">
      <span>Who can join by signing in</span>
      <select name="signUp" defaultValue={value ?? 'invite'}>
        <option value="invite">Only people with an account or an invitation</option>
        <option value="open">{`Anyone whose address ${label} verified`}</option>
      </select>
    </label>
  );
}

/** The admin's own account signs in with the provider, or the button that joins it. */
function Yourself({
  provider,
  label,
  data,
}: {
  provider: 'google' | 'apple';
  label: string;
  data: SignInSetup;
}) {
  const link = useLink(provider);
  const entry = data[provider];
  if (!entry) return null;
  const linked = data.linkedWith.includes(provider);
  return (
    <>
      <Notice tone="info">
        {linked
          ? `Your account signs in with ${label}.`
          : `Sign in with ${label} yourself to check it: it sends you back here with your account joined.`}
      </Notice>
      <FormError error={link.error} />
      {!linked && entry.available && (
        <div className="acts-row">
          <button
            type="button"
            className="b"
            data-provider={provider}
            disabled={link.busy}
            onClick={() => void link.run()}
          >
            <ProviderLogo provider={provider} />
            Sign in with {label}
          </button>
        </div>
      )}
    </>
  );
}

export function GoogleSetup({ data }: { data: SignInSetup }) {
  const save = useAdminAction();
  const [removing, setRemoving] = useState(false);
  const google = data.google;
  const saved = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void save
      .run('/v1/admin/sign-in/google', {
        clientId: input(form, 'clientId'),
        clientSecret: input(form, 'clientSecret'),
        signUp: input(form, 'signUp'),
      })
      .then((done) => {
        const secret = form.elements.namedItem('clientSecret');
        if (done && secret instanceof HTMLInputElement) secret.value = '';
      });
  };
  return (
    <section className="ygroup" id="google" aria-labelledby="g-google">
      <div className="gh">
        <h2 id="g-google">Sign in with Google</h2>
      </div>
      <div className="guide-step">
        <p>
          In Google Cloud, under APIs &amp; Services, Credentials, create an OAuth client ID of type
          Web application, and add this authorised redirect URI:
        </p>
        <div className="fld">
          <span>Redirect URI</span>
          <Copyable value={data.socialRedirectUris.google} />
        </div>
        <p>
          It can be a client of its own or the one your Google connector uses. Its consent screen
          needs only the email, profile and openid scopes.
        </p>
      </div>
      {google && !google.available && (
        <Notice tone="error">Google sign-in is saved but the server could not use it.</Notice>
      )}
      <form className="pane form account" aria-label="Google" onSubmit={saved}>
        <label className="fld">
          <span>Client ID</span>
          <input
            name="clientId"
            required
            autoComplete="off"
            spellCheck={false}
            placeholder="123-abc.apps.googleusercontent.com"
            defaultValue={google?.clientId ?? ''}
          />
        </label>
        <label className="fld">
          <span>Client secret</span>
          <input
            name="clientSecret"
            type="password"
            autoComplete="off"
            required={!google}
            placeholder={google ? 'Leave empty to keep the saved one' : ''}
          />
        </label>
        <SignUpChoice label="Google" value={google?.signUp} />
        <FormError error={save.error} />
        <div className="acts-row">
          <button type="submit" className="b primary" disabled={save.busy}>
            Save
          </button>
          {google && (
            <button type="button" className="b" onClick={() => setRemoving(true)}>
              Remove
            </button>
          )}
        </div>
      </form>
      <Yourself provider="google" label="Google" data={data} />
      {removing && (
        <Confirm
          title="Remove Google sign-in?"
          text="People who signed in with Google sign in another way, which joins their account again by its address."
          action="Remove"
          path="/v1/admin/sign-in/google/delete"
          onClose={() => setRemoving(false)}
        />
      )}
    </section>
  );
}

export function AppleSetup({ data }: { data: SignInSetup }) {
  const save = useAdminAction();
  const [removing, setRemoving] = useState(false);
  const apple = data.apple;
  const saved = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const key = form.elements.namedItem('privateKey');
    void save
      .run('/v1/admin/sign-in/apple', {
        clientId: input(form, 'clientId'),
        teamId: input(form, 'teamId'),
        keyId: input(form, 'keyId'),
        privateKey: key instanceof HTMLTextAreaElement ? key.value : '',
        signUp: input(form, 'signUp'),
      })
      .then((done) => {
        if (done && key instanceof HTMLTextAreaElement) key.value = '';
      });
  };
  return (
    <section className="ygroup" id="apple" aria-labelledby="g-apple">
      <div className="gh">
        <h2 id="g-apple">Sign in with Apple</h2>
      </div>
      <div className="guide-step">
        <p>
          In your Apple developer account, under Certificates, Identifiers &amp; Profiles: add a
          Services ID with Sign in with Apple, give it this server’s domain and this return URL,
          then add a key with Sign in with Apple and download it (a .p8 file).
        </p>
        <div className="fld">
          <span>Return URL</span>
          <Copyable value={data.socialRedirectUris.apple} />
        </div>
        <p>
          To email people who hide their address from Apple, register the address this server sends
          from under Sign in with Apple for Email Communication.
        </p>
      </div>
      {apple && !apple.available && (
        <Notice tone="error">
          Sign in with Apple is saved but its key could not sign. The server tries again every
          minute.
        </Notice>
      )}
      <form className="pane form account" aria-label="Apple" onSubmit={saved}>
        <label className="fld">
          <span>Services ID</span>
          <input
            name="clientId"
            required
            autoComplete="off"
            spellCheck={false}
            placeholder="com.example.signin"
            defaultValue={apple?.clientId ?? ''}
          />
        </label>
        <label className="fld">
          <span>Team ID</span>
          <input
            name="teamId"
            required
            autoComplete="off"
            spellCheck={false}
            maxLength={10}
            defaultValue={apple?.teamId ?? ''}
          />
        </label>
        <label className="fld">
          <span>Key ID</span>
          <input
            name="keyId"
            required
            autoComplete="off"
            spellCheck={false}
            maxLength={10}
            defaultValue={apple?.keyId ?? ''}
          />
        </label>
        <label className="fld">
          <span>Key (.p8)</span>
          <textarea
            name="privateKey"
            rows={5}
            autoComplete="off"
            spellCheck={false}
            required={!apple}
            placeholder={
              apple ? 'Leave empty to keep the saved key' : '-----BEGIN PRIVATE KEY-----'
            }
          />
        </label>
        <SignUpChoice label="Apple" value={apple?.signUp} />
        <FormError error={save.error} />
        <div className="acts-row">
          <button type="submit" className="b primary" disabled={save.busy}>
            Save
          </button>
          {apple && (
            <button type="button" className="b" onClick={() => setRemoving(true)}>
              Remove
            </button>
          )}
        </div>
      </form>
      <Yourself provider="apple" label="Apple" data={data} />
      {removing && (
        <Confirm
          title="Remove Sign in with Apple?"
          text="People who signed in with Apple sign in another way, which joins their account again by its address. Someone who hid their address from Apple has no other way in until an admin helps."
          action="Remove"
          path="/v1/admin/sign-in/apple/delete"
          onClose={() => setRemoving(false)}
        />
      )}
    </section>
  );
}
