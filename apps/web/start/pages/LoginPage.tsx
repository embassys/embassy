import type { SignInInfo } from '@embassys/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate } from '../../app/router';
import { brandNamed, useBrand } from '../../app/brand';
import { Notice } from '../../app/ui/bits';
import { Icon } from '../../app/ui/icons';
import { after, CodeField, Resend } from '../email-sign-in';
import { SecondStep, usePasskey } from '../second-step';
import { useSession } from '../../app/session';
import { useSearch } from '../../app/router';
import { Loading } from '../../app/ui/bits';
import {
  authSend,
  EmailField,
  follow,
  Form,
  GateBelow,
  Host,
  hostOf,
  oauthQuery,
  Or,
  PasswordField,
  ProviderButton,
  providerError,
  providerHints,
  SignInPage,
  signInQuery,
  SocialButtons,
  startProvider,
  value,
  WaitingToJoin,
  Who,
} from '../signin';

/** Where a phone app's sign-in comes back to, to hand the app its code. */
const PHONE_RETURN = '/app/mobile/return';

/** Where to go after signing in: a page of the app, else Home. */
function nextOf(search: Record<string, string>): string {
  const next = search.next ?? '';
  return /^\/app(\/[\w./?=&%-]*)?$/.test(next) && !next.includes('//') ? next : '/app/home';
}

/**
 * The sign-in page asks one thing at a time (D194), each step at its own
 * address (`?step=`), so Back and reloading keep the place.
 */
type Step =
  | 'start'
  | 'password'
  | 'code'
  | 'link'
  | 'two-step'
  | 'sign-up'
  | 'confirm'
  | 'forgot'
  | 'reset';
const STEPS: readonly Step[] = [
  'start',
  'password',
  'code',
  'link',
  'two-step',
  'sign-up',
  'confirm',
  'forgot',
  'reset',
];
/** Steps about one address: without it (a new tab, say) the page starts again. */
const NEEDS_EMAIL: readonly Step[] = ['password', 'code', 'link', 'confirm', 'reset'];

/** The address being signed in, kept for this tab only, so a reload keeps the step. */
const EMAIL_KEY = 'embassy.sign-in.email';
function remembered(): string {
  try {
    return sessionStorage.getItem(EMAIL_KEY) ?? '';
  } catch {
    return '';
  }
}
function remember(email: string) {
  try {
    sessionStorage.setItem(EMAIL_KEY, email);
  } catch {
    // Without storage, a reload starts again.
  }
}

/** This page at another step, the rest of its address kept (an assistant's signed request too). */
function stepHref(step: Step): string {
  const query = new URLSearchParams(location.search);
  query.delete('step');
  query.delete('second_step');
  // A refusal belonged to the step it came back to.
  query.delete('error');
  if (step !== 'start') query.set('step', step);
  const text = query.toString();
  return `/app/login${text ? `?${text}` : ''}`;
}

export function LoginPage() {
  const { data: info } = useQuery(signInQuery);
  const { state: session } = useSession();
  const search = useSearch();
  useEffect(() => {
    if (!info) return;
    if (info.setup) {
      location.replace('/app/setup');
      return;
    }
    if (session.status === 'ready' && !search.sig && search.next !== PHONE_RETURN) {
      location.replace(nextOf(search));
    }
  }, [info, session.status, search]);
  if (!info || info.setup) return <Loading label="Loading…" />;
  if (session.status === 'ready' && !search.sig && search.next !== PHONE_RETURN)
    return <Loading label="Opening…" />;
  return (
    <LoginInner
      info={info}
      signedIn={session.status === 'ready' ? session.me.email : null}
      search={search}
    />
  );
}

function LoginInner({
  info,
  signedIn,
  search,
}: {
  info: SignInInfo;
  signedIn: string | null;
  search: Record<string, string>;
}) {
  const next = nextOf(search);
  const password = info.password !== false;
  const oidc = info.oidc ?? null;
  const providers = info.providers ?? [];
  // Signed out just now: the provider asks again rather than sign the
  // browser straight back in with the session it still holds.
  const signedOut = search.signed_out === '1';
  const hints = signedOut ? { ...providerHints(search), max_age: '0' } : providerHints(search);
  // A refusal comes back here, to the same page with the same next page and hints.
  const errorPage = `/app/login?${new URLSearchParams({ next, ...hints })}`;
  const server = info.server_name ?? 'this server';
  const host = hostOf(info.public_url, server);
  const brand = useBrand();
  // A server without a brand of its own shows no wordmark: the card names it and its address (D194).
  const named = brandNamed();
  // The provider is the only way in: go straight there, as the phones do
  // (D62, D190), unless it just sent the person back with a refusal to read
  // here. If starting fails, the page shows its button as usual.
  const [failed, setFailed] = useState(false);
  const codes = info.email_codes === true;
  const links = info.sign_in_links === true;
  const passwordSignUp = password && info.email_sign_up === true;
  const codeSignUp = codes && info.email_sign_up === true;
  /** Ways that start with the address: a password, a code, a link. */
  const byEmail = password || codes || links;
  const [email, setEmail] = useState('');
  useEffect(() => setEmail((now) => now || remembered()), []);
  /** A password just chosen again with a code: the page says so at the password step. */
  const [changed, setChanged] = useState('');
  /** A refusal of "Email me a code instead" and the like, which have no form of their own. */
  const [sideError, setSideError] = useState('');
  const side = (send: () => Promise<unknown>) => {
    setSideError('');
    send().catch((failure: Error) => setSideError(failure.message));
  };
  const asked = search.second_step === '1' ? 'two-step' : (search.step ?? 'start');
  let step: Step = STEPS.includes(asked as Step) ? (asked as Step) : 'start';
  // A phone app's "Create an account" opens the form for it (D194).
  if (step === 'start' && search.screen_hint === 'sign-up' && (passwordSignUp || codeSignUp))
    step = 'sign-up';
  if (NEEDS_EMAIL.includes(step) && !email && typeof window !== 'undefined' && !remembered())
    step = 'start';
  const go = (to: Step, address = email) => {
    if (address) {
      remember(address);
      setEmail(address);
    }
    navigate(stepHref(to));
  };
  const ways = [...(oidc?.available ? ['oidc'] : []), ...providers.map((entry) => entry.id)];
  const onlyWay =
    ways.length === 1 && !byEmail && step === 'start' && !search.error && !signedIn && !failed
      ? ways[0]!
      : null;
  const started = useRef(false);
  useEffect(() => {
    if (!onlyWay || started.current) return;
    started.current = true;
    startProvider({ provider: onlyWay, next, errorPage, hints }).catch(() => setFailed(true));
  }, [onlyWay, next, errorPage, hints]);
  const passkey = usePasskey(next, info.passkeys === true && step === 'start' && !onlyWay);
  /** The name a refusal is put in: the provider it came from, as far as the page can tell. */
  const refusedBy = oidc?.label ?? (providers.length === 1 ? providers[0]!.label : 'the provider');
  const recover = info.recover !== false;
  const below = (line?: ReactNode) => (
    <GateBelow host={host} recover={recover}>
      {line}
    </GateBelow>
  );
  const back = (
    <button type="button" className="lnk" onClick={() => go('start')}>
      Back to sign in
    </button>
  );
  /** Sends a sign-in code to the address, then asks for it. */
  const sendCode = async (to: string) => {
    await authSend('/email-otp/send-verification-otp', { email: to, type: 'sign-in' });
    go('code', to);
  };
  /** Sends a sign-in link to the address, then says it is on its way. */
  const sendLink = async (to: string) => {
    await authSend('/sign-in/magic-link', {
      email: to,
      // An assistant's sign-in comes back to this page, to go on to its consent page.
      callbackURL: oauthQuery() ? `/app/login${location.search}` : next,
      errorCallbackURL: '/app/login',
    });
    go('link', to);
  };

  if (signedIn && next === PHONE_RETURN)
    return (
      <SignInPage
        title="Sign in to the app"
        note={`Your phone app is signing in to ${server}.`}
        icon="person"
        center
        below={below()}
      >
        {/* A plain form: the server answers with the app's own link, or the sign-in page. */}
        <form method="post" action={PHONE_RETURN} className="form">
          <button type="submit" name="choice" value="continue" className="b primary">
            {`Continue as ${signedIn}`}
          </button>
          <button type="submit" name="choice" value="another" className="b">
            Use another account
          </button>
        </form>
      </SignInPage>
    );
  // Signed in with the provider, and the account waits for an admin (D177).
  if (search.error === 'account_pending_approval')
    return <WaitingToJoin server={server} back={errorPage} />;
  if (onlyWay)
    return (
      // The provider's name can be the server's own, so this names no one.
      <SignInPage title="Opening sign-in…" center icon="key" below={below()} />
    );

  // A deployment's wordmark that is the server's own name names it already.
  const signInTitle = named && brand.name === server ? 'Sign in' : `Sign in to ${server}`;

  if (step === 'password')
    return (
      <SignInPage title="Enter your password" below={below()}>
        <Who email={email} onChange={() => go('start')} />
        {changed && <Notice tone="info">Password saved. Sign in with it.</Notice>}
        {sideError && <Notice tone="error">{sideError}</Notice>}
        <Form
          label="Sign in"
          submit="Sign in"
          onSubmit={async (form) => {
            try {
              const answer = await follow(
                '/sign-in/email',
                { email, password: value(form, 'password'), callbackURL: next },
                next,
              );
              if (answer === 'second-step') go('two-step');
            } catch (failure) {
              const code = (failure as { code?: string }).code;
              // A new account's password works once its address is confirmed: a code is on its way.
              if (code === 'EMAIL_NOT_VERIFIED') return go('confirm');
              if (code === 'INVALID_EMAIL_OR_PASSWORD' && codes)
                throw new Error('That password isn’t right. Try again, or email yourself a code.');
              throw failure;
            }
          }}
          after={
            <>
              {codes && (
                <button
                  type="button"
                  className="b soft"
                  onClick={() => side(() => sendCode(email))}
                >
                  <Icon name="mail" />
                  Email me a code instead
                </button>
              )}
              {!codes && links && (
                <button
                  type="button"
                  className="b soft"
                  onClick={() => side(() => sendLink(email))}
                >
                  <Icon name="mail" />
                  Email me a sign-in link instead
                </button>
              )}
              {!codes && (
                <p className="gate-note">Forgot your password? Ask your admin for a reset link.</p>
              )}
            </>
          }
        >
          {/* For password managers: the address this password belongs to. */}
          <input type="email" name="email" autoComplete="username" value={email} readOnly hidden />
          <PasswordField
            autoFocus
            aside={
              codes ? (
                <button type="button" className="lnk" onClick={() => go('forgot')}>
                  Forgot?
                </button>
              ) : undefined
            }
          />
        </Form>
      </SignInPage>
    );

  if (step === 'code')
    return (
      <SignInPage
        title="Check your email"
        icon="mail"
        note={
          codeSignUp ? (
            <>
              We sent a code to <b>{email}</b>. It works once, for 10 minutes.
            </>
          ) : (
            <>
              If <b>{email}</b> has an account here, we sent it a code. It works once, for 10
              minutes.
            </>
          )
        }
        below={below()}
      >
        <Form
          label="Enter your code"
          submit="Sign in"
          onSubmit={async (form) => {
            const answer = await follow(
              '/sign-in/email-otp',
              { email, otp: value(form, 'code') },
              after(next),
            );
            if (answer === 'second-step') go('two-step');
          }}
          after={
            <p className="gate-quiet">
              <Resend
                send={() =>
                  authSend('/email-otp/send-verification-otp', { email, type: 'sign-in' })
                }
              />
              <button type="button" className="lnk" onClick={() => go('start')}>
                Use another email
              </button>
            </p>
          }
        >
          <CodeField kind="email" />
        </Form>
      </SignInPage>
    );

  if (step === 'link')
    return (
      <SignInPage
        title="Check your email"
        icon="mail"
        center
        note={
          <>
            If <b>{email}</b> has an account here, a sign-in link is on its way. It works once, for
            10 minutes.
          </>
        }
        below={below()}
      >
        <p className="gate-quiet">
          <button type="button" className="lnk" onClick={() => go('start')}>
            Use another email
          </button>
        </p>
      </SignInPage>
    );

  if (step === 'two-step')
    return (
      <SignInPage
        title="Two-step sign-in"
        icon="shield"
        note="Enter the code from your authenticator app, or one of your backup codes."
        below={below(back)}
      >
        <SecondStep next={next} />
      </SignInPage>
    );

  if (step === 'confirm')
    return (
      <SignInPage
        title="Confirm your email"
        icon="mail"
        note={
          <>
            To finish, enter the code we sent to <b>{email}</b>. It works for 10 minutes.
          </>
        }
        below={below(back)}
      >
        <Form
          label="Confirm your email"
          submit="Confirm"
          onSubmit={(form) =>
            follow('/email-otp/verify-email', { email, otp: value(form, 'code') }, after(next))
          }
          after={
            <p className="gate-quiet">
              <Resend
                send={() =>
                  authSend('/email-otp/send-verification-otp', {
                    email,
                    type: 'email-verification',
                  })
                }
              />
            </p>
          }
        >
          <CodeField kind="email" />
        </Form>
      </SignInPage>
    );

  if (step === 'forgot')
    return (
      <SignInPage
        title="Reset your password"
        note="We’ll email you a code. Choosing a new password signs you out everywhere else, your assistants too."
        below={below(back)}
      >
        <Form
          label="Reset your password"
          submit="Email me a code"
          onSubmit={async (form) => {
            const to = value(form, 'email');
            await authSend('/email-otp/request-password-reset', { email: to });
            go('reset', to);
          }}
        >
          <EmailField defaultValue={email} autoFocus />
        </Form>
      </SignInPage>
    );

  if (step === 'reset')
    return (
      <SignInPage
        title="Choose a new password"
        note={
          <>
            If <b>{email}</b> has an account here, we sent it a code. It works once, for 10 minutes.
          </>
        }
        below={below(back)}
      >
        <Form
          label="Choose a new password"
          submit="Save password"
          onSubmit={async (form) => {
            await authSend('/email-otp/reset-password', {
              email,
              otp: value(form, 'code'),
              password: value(form, 'password'),
            });
            setChanged(email);
            go('password');
          }}
          after={
            <p className="gate-quiet">
              <Resend send={() => authSend('/email-otp/request-password-reset', { email })} />
            </p>
          }
        >
          <CodeField kind="email" autoSubmit={false} />
          <PasswordField label="New password" isNew />
        </Form>
      </SignInPage>
    );

  const signUpWith = [
    ...(oidc?.sign_up && oidc.available ? [oidc.label] : []),
    ...providers.filter((entry) => entry.sign_up).map((entry) => entry.label),
  ];
  const signUpLine =
    passwordSignUp || codeSignUp ? (
      <>
        New here?{' '}
        <button type="button" className="lnk" onClick={() => go('sign-up')}>
          Create an account
        </button>
      </>
    ) : signUpWith.length ? (
      `New here? Continue with ${signUpWith.join(' or ')} to create your account.`
    ) : undefined;

  if (step === 'sign-up' && (passwordSignUp || codeSignUp))
    return (
      <SignInPage
        title="Create your account"
        note={`You’re joining ${server}.`}
        below={below(
          <>
            Have an account?{' '}
            <button type="button" className="lnk" onClick={() => go('start')}>
              Sign in
            </button>
          </>,
        )}
      >
        {signUpWith.length > 0 && (
          <>
            <div className="gate-stack">
              {oidc?.sign_up && oidc.available && (
                <ProviderButton
                  label={oidc.label}
                  next={next}
                  errorPage={errorPage}
                  hints={{ ...hints, screen_hint: 'sign-up' }}
                />
              )}
              <SocialButtons
                providers={providers.filter((entry) => entry.sign_up)}
                next={next}
                errorPage={errorPage}
              />
            </div>
            <Or />
          </>
        )}
        {passwordSignUp ? (
          <Form
            label="Create your account"
            submit="Create account"
            onSubmit={async (form) => {
              const to = value(form, 'email');
              await authSend('/sign-up/email', {
                email: to,
                password: value(form, 'password'),
                name: '',
                callbackURL: next,
              });
              go('confirm', to);
            }}
          >
            <EmailField defaultValue={email} autoComplete="email" />
            <PasswordField isNew />
          </Form>
        ) : (
          <Form
            label="Create your account"
            submit="Email me a code"
            onSubmit={(form) => sendCode(value(form, 'email'))}
          >
            <EmailField defaultValue={email} autoComplete="email" />
          </Form>
        )}
      </SignInPage>
    );

  const buttons = Boolean(oidc) || providers.length > 0;
  return (
    <SignInPage
      title={signInTitle}
      note={
        !named ? (
          <Host host={host} />
        ) : buttons && byEmail ? (
          'Use the way you signed up.'
        ) : undefined
      }
      below={below(signUpLine)}
    >
      {signedOut && <Notice tone="info">You’re signed out.</Notice>}
      {search.notice && <Notice tone="info">{search.notice}</Notice>}
      {search.error === 'INVALID_TOKEN' ? (
        <Notice tone="error">
          That sign-in link has expired or was used already. Ask for a new one.
        </Notice>
      ) : (
        search.error && (
          <Notice tone="error">{providerError(search.error, refusedBy, server)}</Notice>
        )
      )}
      {signedIn && search.sig && (
        // Back from a sign-in link while an assistant's sign-in waits: it goes on from here.
        <Form
          label="Continue"
          submit={`Continue as ${signedIn}`}
          onSubmit={() => follow('/oauth2/continue', { selected: true }, next)}
        >
          <p className="gate-note">You are signed in.</p>
        </Form>
      )}
      {buttons && (
        <div className="gate-stack">
          {oidc &&
            (oidc.available ? (
              <ProviderButton
                label={oidc.label}
                next={next}
                errorPage={errorPage}
                hints={hints}
                primary={!byEmail}
              />
            ) : (
              <Notice tone="info">
                {`Signing in with ${oidc.label} is unavailable right now. Try again in a minute.`}
              </Notice>
            ))}
          <SocialButtons providers={providers} next={next} errorPage={errorPage} />
        </div>
      )}
      {buttons && (byEmail || passkey.button) && <Or />}
      {byEmail ? (
        <Form
          label="Sign in"
          submit="Continue"
          onSubmit={async (form) => {
            const to = value(form, 'email');
            if (password) go('password', to);
            else if (codes) await sendCode(to);
            else await sendLink(to);
          }}
        >
          <EmailField passkey={passkey.button} defaultValue={email} onFocus={passkey.offer} />
        </Form>
      ) : (
        passkey.button && (
          // No address to type: the passkey is a button of its own.
          <button type="button" className="b soft" disabled={passkey.busy} onClick={passkey.signIn}>
            <Icon name="key" />
            Sign in with a passkey
          </button>
        )
      )}
      {passkey.error && <Notice tone="error">{passkey.error}</Notice>}
    </SignInPage>
  );
}
