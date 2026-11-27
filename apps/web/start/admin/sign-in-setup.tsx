/**
 * The admin's setup of sign-in with an OpenID Connect provider (D62), as the
 * Google guide: register the redirect URI with the provider, paste its
 * issuer and client here, choose who may join with it, sign in with it once
 * yourself, then, if you like, turn passwords off. Google and Apple (D190)
 * are set up below it, in `./sign-in-social.tsx`.
 */
import type { SignInSetup } from '@embassys/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useAction } from '../../app/data';
import { Link } from '../../app/router';
import { FormError, Loading, Notice } from '../../app/ui/bits';
import { Icon } from '../../app/ui/icons';
import type { Load } from '../context';
import { follow, providerError, read } from '../signin';
import { Confirm, Copyable, field as input, useAdminAction } from './shared';
import { AppleSetup, GoogleSetup } from './sign-in-social';

export const signInSetupQuery: Load<SignInSetup> = {
  queryKey: ['admin', 'sign-in'],
  queryFn: () => read<SignInSetup>('/v1/admin/sign-in'),
};

/** What the page came back with from the provider. */
export interface SignInSetupSearch {
  linked?: string;
  error?: string;
}

export function SignInSetupPage({ search }: { search: SignInSetupSearch }) {
  const { data, error } = useQuery(signInSetupQuery);
  if (error) return <Notice tone="error">{error.message}</Notice>;
  if (!data) return <Loading />;
  return <Setup data={data} search={search} />;
}

function Setup({ data, search }: { data: SignInSetup; search: SignInSetupSearch }) {
  const save = useAdminAction();
  const check = useAdminAction();
  // Signing in with the provider joins the admin's own account to it, and comes back here.
  const link = useAction(() =>
    follow(
      '/link-social',
      {
        provider: 'oidc',
        callbackURL: '/app/admin/sign-in?linked=1',
        errorCallbackURL: '/app/admin/sign-in',
      },
      '/app/admin/sign-in',
    ),
  );
  const passwords = useAdminAction();
  const [removing, setRemoving] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const { oidc } = data;
  const label = oidc?.label ?? 'your provider';
  /** The providers people can sign in with now, by name (D190). */
  const ways = [
    ...(oidc && data.available ? [oidc.label] : []),
    ...(data.google?.available ? ['Google'] : []),
    ...(data.apple?.available ? ['Apple'] : []),
  ];
  const anyWay = ways.join(' or ');
  /** Whether the admin signs in with a provider that works, which turning passwords off needs. */
  const canTurnOff =
    (data.linked && data.available) ||
    (data.linkedWith.includes('google') && Boolean(data.google?.available)) ||
    (data.linkedWith.includes('apple') && Boolean(data.apple?.available));
  const saved = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void save
      .run('/v1/admin/sign-in', {
        issuer: input(form, 'issuer'),
        clientId: input(form, 'clientId'),
        clientSecret: input(form, 'clientSecret'),
        label: input(form, 'label'),
        scopes: input(form, 'scopes'),
        signUp: input(form, 'signUp'),
      })
      .then((done) => {
        const secret = form.elements.namedItem('clientSecret');
        if (done && secret instanceof HTMLInputElement) secret.value = '';
      });
  };
  const checked = (form: HTMLFormElement | null) =>
    void check.run('/v1/admin/sign-in/check', { issuer: form ? input(form, 'issuer') : '' });
  return (
    <div className="narrow wide accounts">
      <Link className="back-lnk" to="/app/admin/access">
        <Icon name="back" />
        Access
      </Link>
      <header className="vh vh-plain">
        <div>
          <h1>
            <span className="tt">How people sign in</span>
          </h1>
          <p className="lede-line">
            People sign in to {data.serverName} with your company’s identity provider (WorkOS
            AuthKit, Okta, Entra ID, Keycloak, Authentik or any other OpenID Connect provider), with
            Google, with Apple, or with any of them. Phones sign in the same way.
          </p>
        </div>
      </header>
      {search.linked && (
        <Notice tone="info">{`Your account now signs in with ${search.linked === 'google' ? 'Google' : search.linked === 'apple' ? 'Apple' : label}.`}</Notice>
      )}
      {search.error && (
        <Notice tone="error">{providerError(search.error, label, data.serverName)}</Notice>
      )}
      {oidc && !data.available && (
        <Notice tone="error">
          {`${oidc.issuer} did not answer when the server started, so its button is hidden. The server looks again every minute.`}
        </Notice>
      )}
      <section className="ygroup" aria-labelledby="g-register">
        <div className="gh">
          <h2 id="g-register">1. Register {data.serverName} with your provider</h2>
        </div>
        <div className="guide-step">
          <p>
            In your provider’s console, add an application (often called a web application or a
            confidential client) using the authorization code flow, and allow this redirect URI:
          </p>
          <div className="fld">
            <span>Redirect URI</span>
            <Copyable value={data.redirectUri} />
          </div>
          <p>If it asks for a sign-in, home or initiate-login address, use:</p>
          <div className="fld">
            <span>Sign-in address</span>
            <Copyable value={data.signInUrl} />
          </div>
          <p>
            Give it the scopes openid, email and profile, and copy its issuer, client ID and client
            secret. The provider must say whether it verified each address (email_verified): only
            verified addresses are joined to accounts here.
          </p>
        </div>
      </section>
      <section className="ygroup" id="provider" aria-labelledby="g-provider">
        <div className="gh">
          <h2 id="g-provider">2. Paste the provider here</h2>
        </div>
        <form className="pane form account" aria-label="Provider" onSubmit={saved}>
          <label className="fld">
            <span>Issuer</span>
            <input
              name="issuer"
              type="url"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="https://auth.example.com"
              defaultValue={oidc?.issuer ?? ''}
            />
          </label>
          <p className="note">
            The address its discovery document is under, at /.well-known/openid-configuration.
          </p>
          <label className="fld">
            <span>Client ID</span>
            <input
              name="clientId"
              required
              autoComplete="off"
              spellCheck={false}
              defaultValue={oidc?.clientId ?? ''}
            />
          </label>
          <label className="fld">
            <span>Client secret</span>
            <input
              name="clientSecret"
              type="password"
              autoComplete="off"
              required={!oidc}
              placeholder={oidc ? 'Leave empty to keep the saved one' : ''}
            />
          </label>
          <label className="fld">
            <span>Button name</span>
            <input
              name="label"
              required
              maxLength={40}
              placeholder="Acme"
              defaultValue={oidc?.label ?? ''}
            />
          </label>
          <p className="note">The sign-in page says “Continue with” and this name.</p>
          <label className="fld">
            <span>Scopes</span>
            <input
              name="scopes"
              autoComplete="off"
              spellCheck={false}
              placeholder={data.defaultScopes.join(' ')}
              defaultValue={oidc?.scopes.join(' ') ?? ''}
            />
          </label>
          <label className="fld">
            <span>Who can join by signing in</span>
            <select name="signUp" defaultValue={oidc?.signUp ?? 'invite'}>
              <option value="invite">Only people with an account or an invitation</option>
              <option value="open">Anyone whose address the provider verified</option>
            </select>
          </label>
          <p className="note">
            Signing in joins an account here with the same address only when the provider verified
            it. Changing the issuer or the client makes everyone join again the same way.
          </p>
          <FormError error={save.error || check.error} />
          <div className="acts-row">
            <button type="submit" className="b primary" disabled={save.busy}>
              Save
            </button>
            <button
              type="button"
              className="b"
              disabled={check.busy}
              onClick={(event) => checked(event.currentTarget.form)}
            >
              Check the issuer
            </button>
            {oidc && (
              <button type="button" className="b" onClick={() => setRemoving(true)}>
                Remove
              </button>
            )}
          </div>
        </form>
      </section>
      {oidc && (
        <section className="ygroup" id="check" aria-labelledby="g-check">
          <div className="gh">
            <h2 id="g-check">3. Sign in with {oidc.label} yourself</h2>
          </div>
          <Notice tone="info">
            {data.linked
              ? `Your account signs in with ${oidc.label}.`
              : `${oidc.label} shows the screens people will see, then sends you back here with your account joined.`}
          </Notice>
          <FormError error={link.error} />
          {!data.linked && data.available && (
            <div className="acts-row">
              <button
                type="button"
                className="b primary"
                disabled={link.busy}
                onClick={() => void link.run()}
              >
                Sign in with {oidc.label}
              </button>
            </div>
          )}
        </section>
      )}
      <GoogleSetup data={data} />
      <AppleSetup data={data} />
      {(oidc || data.google || data.apple) && (
        <section className="ygroup" id="passwords" aria-labelledby="g-passwords">
          <div className="gh">
            <h2 id="g-passwords">Passwords (optional)</h2>
          </div>
          <p className="note">
            {data.password
              ? `People can sign in with a password or with ${anyWay || 'a provider'}. Turn passwords off to have everyone use ${anyWay || 'a provider'}; with only one, phones go straight to it.`
              : `Password sign-in is off. If ${anyWay || 'every provider'} fails, recover with the deploy secret on the sign-in page: that turns passwords on again.`}
          </p>
          <FormError error={passwords.error} />
          <div className="acts-row">
            {data.password ? (
              <button
                type="button"
                className="b"
                disabled={!canTurnOff}
                onClick={() => setTurningOff(true)}
              >
                Turn passwords off
              </button>
            ) : (
              <button
                type="button"
                className="b"
                disabled={passwords.busy}
                onClick={() => void passwords.run('/v1/admin/sign-in/passwords/on')}
              >
                Turn passwords on
              </button>
            )}
          </div>
        </section>
      )}
      {removing && oidc && (
        <Confirm
          title={`Remove ${oidc.label}?`}
          text={
            data.google || data.apple
              ? 'People who signed in with it sign in another way, which joins their account again by its address.'
              : 'People sign in with their passwords again, and passwords are turned on.'
          }
          action="Remove"
          path="/v1/admin/sign-in/delete"
          onClose={() => setRemoving(false)}
        />
      )}
      {turningOff && (
        <Confirm
          title="Turn passwords off?"
          text={`Everyone signs in with ${anyWay}. Someone none of them knows can no longer sign in.`}
          action="Turn off"
          path="/v1/admin/sign-in/passwords/off"
          onClose={() => setTurningOff(false)}
        />
      )}
    </div>
  );
}
