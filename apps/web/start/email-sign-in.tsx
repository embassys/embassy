/**
 * The parts of signing in by email (D191, D194): the code's boxes, sending
 * a new code, and where a sign-in goes on to. Every step answers the same
 * whether the address has an account or not; the server decides whether a
 * code goes out.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { oauthQuery } from './signin';

/** How long "Send a new code" waits after a code went out. */
const RESEND_SECONDS = 30;

/**
 * What an emailed code is made of (D226), as the server makes it: capitals
 * and digits without 0, O, 1, I or L.
 */
const EMAIL_CODE_LENGTH = 8;

/**
 * An emailed code as typed or pasted, as it was sent (D226): in capitals,
 * without spaces, dashes or anything else that is no letter or digit. The
 * server does the same, so a code that reaches it some other way still works.
 */
export function normalizeEmailCode(typed: string): string {
  return typed
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, EMAIL_CODE_LENGTH);
}

/** The two kinds of code the field takes, and how each is typed. */
const KINDS = {
  // An authenticator app's six digits (D192), in two groups of three.
  app: {
    length: 6,
    groups: [0, 1, 2, -1, 3, 4, 5],
    inputMode: 'numeric',
    pattern: '[0-9]{6}',
    clean: (typed: string) => typed.replace(/\D/g, '').slice(0, 6),
  },
  // An emailed code's eight letters and digits (D226), in two groups of four.
  email: {
    length: EMAIL_CODE_LENGTH,
    groups: [0, 1, 2, 3, -1, 4, 5, 6, 7],
    inputMode: 'text',
    pattern: '[A-Z0-9]{8}',
    clean: normalizeEmailCode,
  },
} as const;

/**
 * A code from an email or an authenticator app: one field, drawn as a box
 * per character, that the browser can fill and paste fills at once. An
 * emailed code (`kind="email"`, D226) is eight letters and digits, taken in
 * any case and with spaces or dashes left out; an app's code is six digits.
 * It sends its form once the last character is in, unless `autoSubmit` is off.
 */
export function CodeField({
  kind,
  label = 'Code',
  autoFocus = true,
  autoSubmit = true,
}: {
  kind: keyof typeof KINDS;
  label?: string;
  autoFocus?: boolean;
  /** Off where the form asks for more after the code, such as a new password. */
  autoSubmit?: boolean;
}) {
  const id = useId();
  const shape = KINDS[kind];
  const [code, setCode] = useState('');
  // A page rendered on the server comes up without the focus `autoFocus` asks for.
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  const take = (typed: string, input: HTMLInputElement) => {
    const next = shape.clean(typed);
    // The form is checked and read before React draws the new value: the
    // field holds it already, not what was typed or pasted.
    input.value = next;
    setCode(next);
    if (autoSubmit && next.length === shape.length && next !== code) input.form?.requestSubmit();
  };
  return (
    <div className="fld">
      <span className="sr-only">
        <label htmlFor={id}>{label}</label>
      </span>
      <div className={kind === 'email' ? 'code-boxes eight' : 'code-boxes'}>
        <input
          id={id}
          ref={ref}
          name="code"
          inputMode={shape.inputMode}
          autoComplete="one-time-code"
          {...(kind === 'email'
            ? { autoCapitalize: 'characters', autoCorrect: 'off', spellCheck: false }
            : {})}
          pattern={shape.pattern}
          maxLength={shape.length}
          required
          autoFocus={autoFocus}
          value={code}
          // A pasted code may carry a space or a dash ("7KQ4-M2XA"), which
          // `maxLength` would cut short of its last character.
          onPaste={(event) => {
            event.preventDefault();
            take(event.clipboardData.getData('text'), event.currentTarget);
          }}
          onChange={(event) => take(event.target.value, event.target)}
        />
        <div className="boxes" aria-hidden="true">
          {shape.groups.map((at) =>
            at < 0 ? (
              <i key="gap" className="gap" />
            ) : (
              <i
                key={at}
                className={at === Math.min(code.length, shape.length - 1) ? 'at' : undefined}
              >
                {code[at] ?? ''}
              </i>
            ),
          )}
        </div>
      </div>
    </div>
  );
}

/** Where signing in goes on to: back to the sign-in page while an assistant's sign-in waits. */
export function after(next: string) {
  return oauthQuery() ? `/app/login${location.search}` : next;
}

/** Sends another code to the same address, once a short wait after the last one is over. */
export function Resend({ send }: { send: () => Promise<unknown> }) {
  const [wait, setWait] = useState(RESEND_SECONDS);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  if (wait > 0)
    return <span aria-live="off">{`Send a new code in 0:${String(wait).padStart(2, '0')}`}</span>;
  return (
    <button
      type="button"
      className="lnk"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void send()
          .then(() => setWait(RESEND_SECONDS))
          .finally(() => setBusy(false));
      }}
    >
      Send a new code
    </button>
  );
}
