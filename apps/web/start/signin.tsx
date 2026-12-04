/**
 * The app's pages for people not signed in yet (D40, step 4): setup, sign-in,
 * invites, password resets, admin recovery and an assistant's consent, on
 * the sea page (`SeaPage`), one card asking one thing at a time (D194). They send to the same
 * server endpoints the server's own pages did.
 */
import type { SignInInfo } from '@embassys/contracts';
import { queryOptions } from '@tanstack/react-query';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { api, type Options } from '../app/api';
import { brandNamed, setServedBrand, setServerName } from '../app/brand';
import { Notice } from '../app/ui/bits';
import { Icon, type IconName } from '../app/ui/icons';
import { SeaPage } from '../app/ui/SeaPage';
import { EmbassysWordmark } from '../app/ui/Wordmark';

export type { SignInInfo };

export const PASSWORD_HINT = 'At least 10 characters.';

/**
 * A JSON read from one of Embassy's own routes, through the app's client
 * (`api()`): on the server, from its own handlers as the visitor. A refusal
 * is an `APIError` with the server's own message, which these routes write
 * for people, and its `details`.
 */
export function read<T>(path: string, options: Options = {}): Promise<T> {
  return api<T>(path, 'GET', undefined, { serverMessage: true, ...options });
}

/** POSTs JSON to one of Embassy's own routes, through the app's client, as `read` does. */
export function send<T>(path: string, body: unknown, options: Options = {}): Promise<T> {
  return api<T>(path, 'POST', body, { serverMessage: true, ...options });
}

/**
 * POSTs JSON to Better Auth (`/api/auth/*`), the only calls the app makes
 * without `api()`: Better Auth answers in its own shape, not the server's
 * error envelope, and is never asked before sign-in has a session.
 */
export async function authSend<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`/api/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  // Better Auth always answers in JSON. Anything else came from something in
  // front of the server, such as a firewall that wants the browser to prove
  // itself on a fresh page load first.
  if (!response.headers.get('content-type')?.includes('json'))
    throw new Error('Reload this page, then try again.');
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const text = data.message ?? data.error_description;
    const code = typeof data.code === 'string' ? data.code : undefined;
    // Better Auth's code beside the words, ours for the codes people meet
    // (D194), for a page that answers one itself.
    throw Object.assign(
      new Error(
        (code && AUTH_WORDS[code]) ?? (typeof text === 'string' ? text : 'Something went wrong.'),
      ),
      { code },
    );
  }
  return (await response.json().catch(() => ({}))) as T;
}

/** Better Auth's refusals that people meet on the sign-in pages, in the app's words (D194). */
const AUTH_WORDS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: 'That password isn’t right. Try again.',
  INVALID_PASSWORD: 'That password isn’t right. Try again.',
  INVALID_OTP: 'That code isn’t right. Check the newest email and try again.',
  OTP_EXPIRED: 'That code has expired. Send a new one.',
  OTP_HAS_EXPIRED: 'That code has expired. Send a new one.',
  TOO_MANY_ATTEMPTS: 'Too many tries. Send a new code.',
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: 'Too many tries. Send a new code.',
  INVALID_CODE: 'That code isn’t right. Use the newest one from your app.',
  INVALID_BACKUP_CODE: 'That backup code isn’t right, or was used already.',
  PASSWORD_TOO_SHORT: 'Use at least 10 characters.',
  USER_ALREADY_EXISTS: 'An account with this email exists already. Sign in instead.',
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL:
    'An account with this email exists already. Sign in instead.',
};

/**
 * The signed request in a page's query, as Better Auth's own client takes it
 * (`buildSignedOAuthQuery`): `sig`, the names it signed (`ba_param`) and
 * those parameters, so the page's own beside it (`signed_out`) leave the
 * signature intact. Undefined without a signed request.
 */
export function signedQuery(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const names = new Set(params.getAll('ba_param'));
  if (!params.has('sig') || !names.size) return undefined;
  const signed = new URLSearchParams();
  for (const [key, value] of params)
    if (key === 'sig' || key === 'ba_param' || names.has(key)) signed.append(key, value);
  return signed.toString();
}

/**
 * The signed request an assistant's sign-in carries through sign-in and
 * consent, as the address has it, for Better Auth to check.
 */
export function oauthQuery(): string | undefined {
  return signedQuery(location.search);
}

/**
 * Signs in or decides with Better Auth, then follows its answer; or, for an
 * account with two-step sign-in, answers `second-step` and stays, for the page
 * to ask for the code (D192).
 */
export async function follow(
  path: string,
  body: Record<string, unknown>,
  fallback: string,
): Promise<'second-step' | undefined> {
  const data = await authSend<{
    url?: string;
    redirect_uri?: string;
    redirect?: boolean;
    location?: string;
    twoFactorRedirect?: boolean;
  }>(path, { ...body, oauth_query: oauthQuery() });
  if (data.twoFactorRedirect) return 'second-step';
  location.assign(
    data.url ?? data.redirect_uri ?? (data.redirect ? data.location : undefined) ?? fallback,
  );
  return undefined;
}

/** What the provider's sign-in came back with, as Better Auth's `?error=` names it. */
export function providerError(code: string, label: string, server: string): string {
  switch (code) {
    case 'not_invited':
    case 'signup_disabled':
      return `There is no account on ${server} for the address ${label} gave. Ask an admin for an invitation, then sign in with that address.`;
    case 'email_not_verified':
      return `${label} has not verified your email address. Verify it with ${label}, then try again.`;
    case 'account_not_linked':
      return `An account with this address exists, but ${label} has not verified the address, so they were not joined.`;
    case 'identity_link_required':
      return `The account with this address signs in with another ${label} account. Sign in with that one, or ask an admin.`;
    case 'account_pending_approval':
      return `Your account on ${server} is waiting for the server’s admin to approve it. You can sign in once they have.`;
    case 'account_declined':
      return `The admin of ${server} didn’t approve this account.`;
    case 'access_denied':
      return `Signing in with ${label} was cancelled.`;
    case 'state_mismatch':
    case 'state_not_found':
    case 'please_restart_the_process':
      return 'That sign-in expired or was started in another browser. Try again.';
    case 'password_sign_in_off':
      return 'Password sign-in is off on this server.';
    case 'sign_up_refused':
      return `This address can’t be used to create an account on ${server}.`;
    default:
      return `Signing in with ${label} did not work (${code.slice(0, 60)}). Try again.`;
  }
}

/**
 * Hints the phone apps' sign-in passes on to the provider: `screen_hint` and
 * Android's `max_age=0`.
 */
export function providerHints(search: Record<string, string>): Record<string, string> {
  const hints: Record<string, string> = {};
  if (search.screen_hint === 'sign-in' || search.screen_hint === 'sign-up')
    hints.screen_hint = search.screen_hint;
  if (search.max_age === '0') hints.max_age = '0';
  return hints;
}

/**
 * Starts signing in with a provider, the admin's OpenID Connect provider
 * unless `provider` names Google or Apple (D190), and follows it there.
 */
export function startProvider({
  provider = 'oidc',
  next,
  errorPage,
  hints = {},
  loginHint,
}: {
  provider?: string;
  next: string;
  errorPage: string;
  hints?: Record<string, string>;
  loginHint?: string | undefined;
}) {
  // The hints are OpenID Connect's: Google and Apple take neither, and may refuse them.
  const oidc = provider === 'oidc';
  return follow(
    '/sign-in/social',
    {
      provider,
      callbackURL: next,
      errorCallbackURL: errorPage,
      ...(oidc && Object.keys(hints).length ? { additionalParams: hints } : {}),
      ...(loginHint && provider !== 'apple' ? { loginHint } : {}),
    },
    next,
  );
}

export function ProviderButton({
  provider,
  label,
  next,
  errorPage,
  hints = {},
  loginHint,
  primary = false,
}: {
  /** Google or Apple (D190); the OpenID Connect provider when left out. */
  provider?: string;
  label: string;
  next: string;
  /** Where a refusal lands, with `?error=`. */
  errorPage: string;
  hints?: Record<string, string>;
  loginHint?: string;
  primary?: boolean;
}) {
  const [error, setError] = useState('');
  const start = () => {
    setError('');
    startProvider({ provider, next, errorPage, hints, loginHint }).catch((failure: Error) =>
      setError(failure.message),
    );
  };
  return (
    <>
      <button
        type="button"
        className={primary ? 'b primary' : 'b'}
        data-provider={provider ?? 'oidc'}
        onClick={start}
      >
        {(provider === 'google' || provider === 'apple') && <ProviderLogo provider={provider} />}
        Continue with {label}
      </button>
      {error && <Notice tone="error">{error}</Notice>}
    </>
  );
}

/** Google's "G" and Apple's apple, as each asks its sign-in button to show. */
export function ProviderLogo({ provider }: { provider: 'google' | 'apple' }) {
  return provider === 'google' ? (
    <svg className="provider-logo" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  ) : (
    <svg className="provider-logo" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M16.37 12.6c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.77-3.32-1.8-1.41-.14-2.76.83-3.48.83-.72 0-1.82-.81-3-.79-1.54.02-2.97.9-3.76 2.28-1.6 2.78-.41 6.9 1.15 9.16.77 1.1 1.68 2.34 2.87 2.3 1.15-.05 1.59-.75 2.98-.75 1.39 0 1.78.75 3 .72 1.24-.02 2.02-1.12 2.78-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.4-.92-2.43-3.68zM14.1 5.86c.63-.77 1.06-1.83.94-2.89-.91.04-2.02.61-2.67 1.37-.58.67-1.1 1.76-.96 2.8 1.02.08 2.06-.52 2.69-1.28z"
      />
    </svg>
  );
}

/** The buttons for Google and Apple (D190), those the server offers, in that order. */
export function SocialButtons({
  providers,
  next,
  errorPage,
  loginHint,
}: {
  providers: readonly { id: 'google' | 'apple'; label: string }[];
  next: string;
  errorPage: string;
  loginHint?: string;
}) {
  return (
    <>
      {providers.map((entry) => (
        <ProviderButton
          key={entry.id}
          provider={entry.id}
          label={entry.label}
          next={next}
          errorPage={errorPage}
          {...(loginHint ? { loginHint } : {})}
        />
      ))}
    </>
  );
}

export const signInQuery = queryOptions({
  queryKey: ['sign-in'],
  queryFn: async () => {
    const info = await read<SignInInfo>('/app/api/sign-in', { quiet: true });
    // Before sign-in, the server's brand, or its name, comes with this answer.
    setServerName(info.server_name);
    if (info.brand) setServedBrand(info.brand);
    return info;
  },
  staleTime: 0,
});

/**
 * A page before sign-in (D194): the wordmark, then one card with the step's
 * title and a line under it, then what goes under the card (`below`).
 */
export function SignInPage({
  title,
  heading = true,
  note,
  card = false,
  center = false,
  icon,
  below,
  children,
}: {
  title: string;
  /** The title is the card's heading; otherwise it is for screen readers only. */
  heading?: boolean;
  note?: ReactNode;
  /** A long form, on a wider card. */
  card?: boolean;
  /** A card that only says something, centred with its icon. */
  center?: boolean;
  icon?: IconName;
  below?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <SeaPage card={card} center={center} below={below}>
      {icon && (
        <span className="gate-well" aria-hidden="true">
          <Icon name={icon} />
        </span>
      )}
      <h1 className={heading ? 'gate-h' : 'sr-only'}>{title}</h1>
      {note && <p className="gate-sub">{note}</p>}
      {children}
    </SeaPage>
  );
}

/**
 * What goes under a sign-in card: a line such as "New here? Create an
 * account", the server in use (opening Use another server), and Privacy,
 * Terms and, where the server offers recovery, I run this server.
 */
export function GateBelow({
  host,
  recover = true,
  children,
}: {
  /** The server's address, which no other server can show as its own. */
  host: string;
  recover?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      {children && <p className="gate-below">{children}</p>}
      <a className="gate-server" href="/app/servers/add">
        <Icon name="globe" />
        <span>
          Server: <b>{host}</b>
        </span>
        <span className="sr-only">, use another server</span>
        <Icon name="chevron" />
      </a>
      <nav className="gate-foot" aria-label="About this server">
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
        {/* Recovery with the deploy secret, for the one person who runs the server. */}
        {recover && <a href="/app/recover">I run this server</a>}
      </nav>
      {/* A server without a brand of its own credits the software, small, never as its identity. */}
      {!brandNamed() && (
        <p className="gate-runs">
          Runs on <EmbassysWordmark />
        </p>
      )}
    </>
  );
}

/** The server's address with a lock: on a server without a brand, what tells it apart from any other. */
export function Host({ host }: { host: string }) {
  return (
    <span className="gate-host">
      <Icon name="lock" />
      {host}
    </span>
  );
}

/** The server's address from its public URL, or its name when it has none yet. */
export function hostOf(publicUrl: string | undefined, fallback: string) {
  try {
    return publicUrl ? new URL(publicUrl).host : fallback;
  } catch {
    return fallback;
  }
}

/** A page that has nothing to do: an expired link, an unknown app. */
export function Message({
  title,
  text,
  icon = 'link',
  children,
}: {
  title: string;
  text: string;
  icon?: IconName;
  /** Its own ways on; "Back to sign in" otherwise. */
  children?: ReactNode;
}) {
  return (
    <SignInPage title={title} note={text} center icon={icon}>
      {children ?? (
        <a className="b" href="/app/login">
          Back to sign in
        </a>
      )}
    </SignInPage>
  );
}

/**
 * Someone whose new account waits for an admin's approval (D162, D177): who
 * decides, and that nothing is shared until then. The server sends no email
 * when it is approved, so this promises none.
 */
export function WaitingToJoin({ server, back }: { server: string; back: string }) {
  return (
    <SignInPage
      title="You’re almost in"
      center
      icon="clock"
      note={
        <span data-waiting-to-join>
          An admin of <b>{server}</b> approves each new person. Sign in again once they have.
          Nothing is shared until you’re in.
        </span>
      }
    >
      <a className="b" href={back}>
        Back to sign in
      </a>
    </SignInPage>
  );
}

/** Who is signing in, with the way back to the first step to change it. */
export function Who({ email, onChange }: { email: string; onChange: () => void }) {
  return (
    <div className="gate-who">
      <span className="av" aria-hidden="true">
        {(email.trim()[0] ?? '?').toUpperCase()}
      </span>
      <span className="e">{email}</span>
      <button type="button" className="lnk" onClick={onChange}>
        Change
      </button>
    </div>
  );
}

/** "or", between the providers' buttons and the email. */
export function Or() {
  return (
    <p className="gate-or" aria-hidden="true">
      or
    </p>
  );
}

/**
 * A form that shows the server's refusal under its fields, above its button,
 * and stays usable. `after` goes under the button: another way, a quiet link.
 */
export function Form({
  label,
  submit,
  onSubmit,
  after,
  children,
}: {
  label: string;
  submit: string;
  onSubmit: (form: HTMLFormElement) => Promise<unknown>;
  after?: ReactNode;
  children: ReactNode;
}) {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  // Wait until hydration has attached onSubmit, so an early click never posts the HTML form natively.
  useEffect(() => setReady(true), []);
  const submitted = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // A code that sends itself and a click on Sign in are one send.
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await onSubmit(event.currentTarget);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Something went wrong.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <form
      className="form"
      aria-label={label}
      // Before the page has started, a send never puts a password in the address.
      method="post"
      onSubmit={(event) => void submitted(event)}
      // Says why the browser refused a field next to the form, not only in a passing bubble.
      onInvalidCapture={(event) => {
        const field = event.target as HTMLInputElement;
        // Every refused field fires; the first one is the one to fix first.
        if (field !== event.currentTarget.querySelector(':invalid')) return;
        const name = field.labels?.[0]?.textContent;
        setError((name ? `${name}: ` : '') + field.validationMessage);
      }}
    >
      {children}
      {error && (
        <p className="form-error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </p>
      )}
      <button type="submit" className="b primary" disabled={!ready || busy}>
        {submit}
      </button>
      {after}
    </form>
  );
}

/**
 * A labelled field. `aside` sits at the label's end (Forgot?), `action` inside
 * the field's end (show the password, a passkey); both outside the label, so
 * the field is named by its label alone.
 */
export function Field({
  label,
  aside,
  action,
  hideLabel = false,
  ...input
}: {
  label: string;
  aside?: ReactNode;
  action?: ReactNode;
  hideLabel?: boolean;
} & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  // A page rendered on the server comes up without the focus `autoFocus` asks for.
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (input.autoFocus) ref.current?.focus();
  }, [input.autoFocus]);
  return (
    <div className="fld">
      <span className={hideLabel ? 'sr-only' : undefined}>
        <label htmlFor={id}>{label}</label>
        {aside}
      </span>
      {action ? (
        <div className={'fld-box' + (input.type === 'email' ? ' has-chip' : '')}>
          <input id={id} ref={ref} {...input} />
          {action}
        </div>
      ) : (
        <input id={id} ref={ref} {...input} />
      )}
    </div>
  );
}

/** The email field; `passkey` is the passkey's button in it, and the browser offers saved passkeys as it fills. */
export function EmailField({
  label = 'Email',
  passkey,
  defaultValue,
  autoFocus,
  autoComplete,
  onFocus,
}: {
  label?: string;
  passkey?: ReactNode;
  defaultValue?: string;
  autoFocus?: boolean;
  autoComplete?: string;
  onFocus?: () => void;
}) {
  return (
    <Field
      label={label}
      name="email"
      type="email"
      autoComplete={autoComplete ?? (passkey ? 'username webauthn' : 'username')}
      placeholder="you@example.com"
      required
      defaultValue={defaultValue}
      autoFocus={autoFocus}
      onFocus={onFocus}
      action={passkey}
    />
  );
}

/** A password field with a button that shows what was typed; a new one says whether it is long enough. */
export function PasswordField({
  label = 'Password',
  name = 'password',
  autoComplete,
  isNew = false,
  aside,
  autoFocus,
}: {
  label?: string;
  name?: string;
  autoComplete?: string;
  isNew?: boolean;
  aside?: ReactNode;
  autoFocus?: boolean;
}) {
  const [shown, setShown] = useState(false);
  const [length, setLength] = useState(0);
  return (
    <>
      <Field
        label={label}
        name={name}
        type={shown ? 'text' : 'password'}
        autoComplete={autoComplete ?? (isNew ? 'new-password' : 'current-password')}
        minLength={isNew ? 10 : undefined}
        required
        autoFocus={autoFocus}
        aside={aside}
        spellCheck={false}
        autoCapitalize="off"
        onChange={isNew ? (event) => setLength(event.target.value.length) : undefined}
        action={
          <button
            type="button"
            className="fld-act"
            aria-label="Show characters"
            aria-pressed={shown}
            onClick={() => setShown(!shown)}
          >
            <Icon name="eye" />
          </button>
        }
      />
      {isNew && (
        <p className={'pw-check' + (length >= 10 ? ' ok' : '')} aria-live="polite">
          {length >= 10 && <Icon name="check" />}
          {PASSWORD_HINT}
        </p>
      )}
    </>
  );
}

/** A form field's value by name. */
export function value(form: HTMLFormElement, name: string): string {
  const field = form.elements.namedItem(name);
  return field instanceof HTMLInputElement ? field.value : '';
}
