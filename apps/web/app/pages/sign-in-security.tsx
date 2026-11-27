// Two-step sign-in and passkeys on the account page (D192). Both talk to
// Better Auth on this server; another server's own page manages its own.
// Turning two-step sign-in on or off, new backup codes, and adding or removing
// a passkey each need a recent sign-in: the server says so, and the dialog
// offers to sign in again.
import { startRegistration } from "@simplewebauthn/browser";
import { useState, type FormEvent } from "react";
import { encode } from "uqr";
import { authSend } from "../../start/signin";
import { useLoad } from "../data";
import { activeServer } from "../servers";
import { useSession } from "../session";
import { copyText, Dialog, FormError, Notice, useToast } from "../ui/bits";
import { Icon } from "../ui/icons";

interface Passkey {
  id: string;
  name?: string | null;
  createdAt?: string | null;
}

/** How this account signs in: two-step sign-in, a password of its own, its passkeys. */
export interface SignInState {
  twoStep: boolean;
  password: boolean;
  passkeys: Passkey[];
}

async function authRead<T>(path: string): Promise<T> {
  const response = await fetch(`/api/auth${path}`, { credentials: "same-origin" });
  if (!response.ok) throw new Error("Couldn’t load how you sign in. Try again.");
  return (await response.json()) as T;
}

/** This account's sign-in, or null on another server's page (D152). */
export function useSignInState() {
  return useLoad(async (): Promise<SignInState | null> => {
    if (activeServer()) return null;
    const [session, accounts, passkeys] = await Promise.all([
      authRead<{ user?: { twoFactorEnabled?: boolean } } | null>("/get-session"),
      authRead<{ providerId: string }[]>("/list-accounts"),
      authRead<Passkey[]>("/passkey/list-user-passkeys"),
    ]);
    return {
      twoStep: session?.user?.twoFactorEnabled === true,
      password: accounts.some((account) => account.providerId === "credential"),
      passkeys,
    };
  }, []);
}

/** A change refused for want of a recent sign-in, told apart from other failures. */
export function useChange() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    setStale(false);
    try {
      await action();
      return true;
    } catch (failure) {
      if ((failure as { code?: string }).code === "SESSION_NOT_FRESH") setStale(true);
      else if ((failure as Error).name !== "NotAllowedError") setError((failure as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setError("");
    setStale(false);
  };
  return { busy, error, stale, run, reset };
}

/** Why a change waits, with the way to sign in again. */
export function SignInAgain() {
  const { signOut } = useSession();
  return (
    <Notice tone="info">
      For your safety, sign in again to change how you sign in.{" "}
      <button type="button" className="lnk" onClick={() => void signOut()}>
        Sign in again
      </button>
    </Notice>
  );
}

/** A QR code an authenticator app scans, drawn as squares. */
export function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 2 });
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for your authenticator app" shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path
        fill="#000"
        d={data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join("")}
      />
    </svg>
  );
}

/** The backup codes, shown once, with a way to copy them. */
function BackupCodes({ codes }: { codes: string[] }) {
  const toast = useToast();
  return (
    <>
      <p className="note">Save these backup codes somewhere safe, like a password manager. Each one signs you in once if you lose your phone. They’re shown only now.</p>
      <ul className="codes" aria-label="Backup codes">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <button
        type="button"
        className="b sm"
        onClick={(event) => void copyText(codes.join("\n"), event.currentTarget).then(() => toast("Backup codes copied."))}
      >
        Copy codes
      </button>
    </>
  );
}

function PasswordField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="fld">
      <span>Your password</span>
      <input name="password" type="password" autoComplete="current-password" required value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** Turning two-step sign-in on (an app, its first code, backup codes) or off. */
export function TwoStepDialog({ open, onClose, state, reload }: { open: boolean; onClose: () => void; state: SignInState; reload: () => void }) {
  const toast = useToast();
  const change = useChange();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<{ uri: string; codes: string[] } | null>(null);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const close = () => {
    setPassword("");
    setCode("");
    setSetup(null);
    setNewCodes(null);
    change.reset();
    onClose();
  };
  const withPassword = state.password ? { password } : {};
  const start = (e: FormEvent) => {
    e.preventDefault();
    void change.run(async () => {
      const made = await authSend<{ totpURI: string; backupCodes: string[] }>("/two-factor/enable", withPassword);
      setSetup({ uri: made.totpURI, codes: made.backupCodes });
      setPassword("");
    });
  };
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    void change.run(async () => {
      await authSend("/two-factor/verify-totp", { code: code.replace(/\s+/g, "") });
      toast("Two-step sign-in is on.");
      reload();
      close();
    });
  };
  const turnOff = () =>
    void change.run(async () => {
      await authSend("/two-factor/disable", withPassword);
      toast("Two-step sign-in is off.");
      reload();
      close();
    });
  const renew = () =>
    void change.run(async () => {
      const made = await authSend<{ backupCodes: string[] }>("/two-factor/generate-backup-codes", withPassword);
      setNewCodes(made.backupCodes);
      setPassword("");
    });
  const key = setup ? (new URL(setup.uri).searchParams.get("secret") ?? "") : "";
  const actions = (button: React.ReactNode) => (
    <div className="acts-row">
      <span className="sp" />
      <button type="button" className="b sm quiet" onClick={close}>
        {newCodes ? "Done" : "Cancel"}
      </button>
      {button}
    </div>
  );
  return (
    <Dialog title="Two-step sign-in" open={open} onClose={close}>
      {state.twoStep ? (
        newCodes ? (
          <div className="form">
            <BackupCodes codes={newCodes} />
            <p className="note">Your old backup codes no longer work.</p>
            {actions(null)}
          </div>
        ) : (
          <form className="form" aria-label="Two-step sign-in" onSubmit={(e) => e.preventDefault()}>
            <p>On. Signing in with a password or an email code also asks for the code from your authenticator app. Google, Apple and passkeys sign in as before.</p>
            {state.password && <PasswordField value={password} onChange={setPassword} />}
            {change.stale && <SignInAgain />}
            <FormError error={change.error} />
            <div className="acts-row">
              <button type="button" className="b sm" disabled={change.busy || (state.password && !password)} onClick={renew}>
                New backup codes
              </button>
              <span className="sp" />
              <button type="button" className="b sm danger" disabled={change.busy || (state.password && !password)} onClick={turnOff}>
                Turn off
              </button>
            </div>
          </form>
        )
      ) : setup ? (
        <form className="form" aria-label="Set up two-step sign-in" onSubmit={confirm}>
          <p>Scan this with an authenticator app, like Google Authenticator, Microsoft Authenticator or 1Password.</p>
          <QrCode text={setup.uri} />
          <p className="note">
            Can’t scan it? Enter this key in the app: <code className="totp-key">{key.replace(/(.{4})/g, "$1 ").trim()}</code>
          </p>
          <BackupCodes codes={setup.codes} />
          <label className="fld">
            <span>Code from your app</span>
            <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="123456" required value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          {change.stale && <SignInAgain />}
          <FormError error={change.error} />
          {actions(
            <button type="submit" className="b sm primary" disabled={change.busy}>
              Turn on
            </button>,
          )}
        </form>
      ) : (
        <form className="form" aria-label="Turn on two-step sign-in" onSubmit={start}>
          <p>Ask for a code from an authenticator app on your phone each time you sign in with a password or an email code. Google, Apple and passkeys sign in as before.</p>
          <p className="note">If you lose your phone, a backup code gets you in. Without either, only an admin can help.</p>
          {state.password && <PasswordField value={password} onChange={setPassword} />}
          {change.stale && <SignInAgain />}
          <FormError error={change.error} />
          {actions(
            <button type="submit" className="b sm primary" disabled={change.busy}>
              Set up
            </button>,
          )}
        </form>
      )}
    </Dialog>
  );
}

/** What to call a passkey made on this device, until the person renames it. */
export function deviceName(): string {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return "Android";
  if (/Mac/.test(agent)) return "Mac";
  if (/Windows/.test(agent)) return "Windows";
  if (/Linux/.test(agent)) return "Linux";
  return "Passkey";
}

function addedOn(at: string | null | undefined): string {
  if (!at) return "";
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : `Added ${date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
}

/** Your passkeys, each with Remove, and adding one on this device. */
export function PasskeysDialog({ open, onClose, state, reload }: { open: boolean; onClose: () => void; state: SignInState; reload: () => void }) {
  const toast = useToast();
  const change = useChange();
  const close = () => {
    change.reset();
    onClose();
  };
  const add = () =>
    void change.run(async () => {
      const options = await fetch("/api/auth/passkey/generate-register-options", { credentials: "same-origin" });
      if (!options.ok) {
        const data = (await options.json().catch(() => ({}))) as { code?: string; message?: string };
        throw Object.assign(new Error(data.message ?? "Couldn’t start adding a passkey. Try again."), { code: data.code });
      }
      const response = await startRegistration({ optionsJSON: await options.json() });
      await authSend("/passkey/verify-registration", { response, name: deviceName() });
      toast("Passkey added. You can sign in with it now.");
      reload();
    });
  const remove = (passkey: Passkey) =>
    void change.run(async () => {
      await authSend("/passkey/delete-passkey", { id: passkey.id });
      toast("Passkey removed.");
      reload();
    });
  return (
    <Dialog title="Passkeys" open={open} onClose={close}>
      <div className="form">
        <p>Sign in with your face, fingerprint or device PIN instead of a password. A passkey works only on this server’s own site, so a fake one can’t use it.</p>
        {state.passkeys.length > 0 && (
          <div className="slist hcard" aria-label="Your passkeys">
            {state.passkeys.map((passkey) => (
              <div key={passkey.id} className="hrow">
                <span className="t">
                  <span className="t1">{passkey.name || "Passkey"}</span>
                  <span className="t2">{addedOn(passkey.createdAt)}</span>
                </span>
                <button type="button" className="b sm" disabled={change.busy} onClick={() => remove(passkey)}>
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
        {change.stale && <SignInAgain />}
        <FormError error={change.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Done
          </button>
          <button type="button" className="b sm primary" disabled={change.busy} onClick={add}>
            <Icon name="plus" /> Add a passkey
          </button>
        </div>
      </div>
    </Dialog>
  );
}
