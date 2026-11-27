/**
 * Two-step sign-in's second step and signing in with a passkey (D192), on
 * the sign-in page. The second step takes the authenticator app's code, or
 * one of the backup codes for a lost phone; email never stands in for it.
 */
import {
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  WebAuthnError,
} from '@simplewebauthn/browser';
import { useRef, useState } from 'react';
import { Icon } from '../app/ui/icons';
import { after, CodeField } from './email-sign-in';
import { Field, follow, Form, value } from './signin';

/** The code that finishes a sign-in with two-step sign-in on. */
export function SecondStep({ next }: { next: string }) {
  const [backup, setBackup] = useState(false);
  return (
    <Form
      label="Two-step sign-in"
      submit="Sign in"
      onSubmit={(form) =>
        follow(
          backup ? '/two-factor/verify-backup-code' : '/two-factor/verify-totp',
          { code: value(form, 'code').replace(/\s+/g, '') },
          after(next),
        )
      }
      after={
        <p className="gate-quiet">
          <button type="button" className="lnk" onClick={() => setBackup(!backup)}>
            {backup ? 'Use your authenticator app instead' : 'Use a backup code'}
          </button>
        </p>
      }
    >
      {backup ? (
        <Field
          key="backup"
          label="Backup code"
          name="code"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          autoFocus
          required
        />
      ) : (
        <CodeField key="app" kind="app" label="Code from your app" />
      )}
    </Form>
  );
}

async function passkeySignIn(next: string, autofill: boolean) {
  const options = await fetch('/api/auth/passkey/generate-authenticate-options', {
    credentials: 'same-origin',
  });
  if (!options.ok || !options.headers.get('content-type')?.includes('json'))
    throw new Error('Passkeys are unavailable right now. Try again.');
  const response = await startAuthentication({
    optionsJSON: await options.json(),
    useBrowserAutofill: autofill,
  });
  await follow('/passkey/verify-authentication', { response }, after(next));
}

/** Closing the browser's own prompt, or a newer prompt taking its place, is no failure. */
function cancelled(failure: unknown) {
  if (failure instanceof WebAuthnError)
    return failure.code === 'ERROR_CEREMONY_ABORTED' || failure.name === 'NotAllowedError';
  const name = (failure as Error)?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

/**
 * Signing in with a passkey on this device or a security key (D192, D194):
 * the browser offers saved passkeys in the email field's autofill, where it
 * can, and the button in the field asks for one. The offer starts once the
 * field is first used, not as the page opens: asking for a passkey stores a
 * challenge, and merely opening the page writes nothing (endpoint rules).
 */
export function usePasskey(next: string, on: boolean) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The browser's autofill offer, started the first time the email field is focused.
  const offered = useRef(false);
  const offer = () => {
    if (!on || offered.current) return;
    offered.current = true;
    void browserSupportsWebAuthnAutofill().then((supported) => {
      if (supported) passkeySignIn(next, true).catch(() => {});
    });
  };
  const signIn = async () => {
    setBusy(true);
    setError('');
    try {
      await passkeySignIn(next, false);
    } catch (failure) {
      if (!cancelled(failure))
        setError(
          failure instanceof WebAuthnError
            ? 'This device couldn’t use a passkey. Try another way to sign in.'
            : (failure as Error).message,
        );
    } finally {
      setBusy(false);
    }
  };
  const button = on ? (
    <button
      type="button"
      className="fld-act chip"
      aria-label="Sign in with a passkey"
      disabled={busy}
      onClick={() => void signIn()}
    >
      <Icon name="key" />
      Passkey
    </button>
  ) : undefined;
  return { button, offer, signIn: () => void signIn(), busy, error };
}
