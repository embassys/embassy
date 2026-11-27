// Your account (D174): who you are and the username people find you by, then
// rows for your agents, share links, who you blocked, signing in, other
// servers, and at the foot deleting your account. A new account chooses its
// username here first, which cannot change.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { authSend } from "../../start/signin";
import { api } from "../api";
import { Link, paths } from "../router";
import { otherServers, signOutEverywhere } from "../servers";
import { clearBrowserStorage } from "../browser-storage";
import { useGuest, useReady, useSession } from "../session";
import { Avatar, copyText, Dialog, FormError, Notice, useSubmit, useToast } from "../ui/bits";
import { Icon } from "../ui/icons";
import { BlockedList, useBlocked } from "./blocking";
import { isLocked, SecretKeyDialog, useKeys } from "./secret-key";
import { PasskeysDialog, TwoStepDialog, useSignInState } from "./sign-in-security";

export function AccountPage({ onboarding = false }: { onboarding?: boolean }) {
  const { me } = useReady();
  return onboarding || !me.handle_confirmed ? <ChooseUsername /> : <Settings />;
}

function Settings() {
  const { setup } = useReady();
  const guest = useGuest();
  const { signOut } = useSession();
  const blocked = useBlocked();
  const [open, setOpen] = useState<"" | "name" | "blocked" | "password" | "two-step" | "passkeys" | "lock">("");
  // Locking your accounts (D201), where this browser can be a device.
  const keys = useKeys();
  // Two-step sign-in and passkeys (D192), where the server offers them.
  const signIn = useSignInState();
  const security = signIn.data ?? null;
  // `/account/password` opens the Password dialog, from the account menu.
  useEffect(() => {
    if (location.hash === "#password" && setup.password) setOpen("password");
  }, [setup.password]);
  const servers = guest ? [] : otherServers();
  const nBlocked = blocked.data ? blocked.data.people.length + blocked.data.servers.length : null;
  const close = () => setOpen("");
  return (
    <div className="narrow acc2">
      <header className="vh">
        <div>
          <h1>Your account</h1>
        </div>
      </header>
      <Profile onEdit={() => setOpen("name")} />

      <OwnAgents />

      {!guest && (
        <section aria-labelledby="h-acc-share">
          <div className="hsh">
            <h2 id="h-acc-share">Share links</h2>
          </div>
          <div className="slist hcard" data-share-links>
            <Link className="hrow" to={paths.links("out")}>
              <span className="t">
                <span className="t1">Your share links</span>
                <span className="t2">For people without an account</span>
              </span>
              <Icon name="chevron" className="hchev" />
            </Link>
            <Link className="hrow" to={paths.links("in")} data-saved-links>
              <span className="t">
                <span className="t1">Links you saved</span>
                <span className="t2">Your agents can use them</span>
              </span>
              <Icon name="chevron" className="hchev" />
            </Link>
          </div>
        </section>
      )}

      <section aria-labelledby="h-acc-privacy">
        <div className="hsh">
          <h2 id="h-acc-privacy">Privacy</h2>
        </div>
        <div className="slist hcard">
          <button type="button" className="hrow" onClick={() => setOpen("blocked")} data-blocked>
            <span className="t">
              <span className="t1">Blocked people</span>
            </span>
            {nBlocked !== null && <span className="hdue">{nBlocked}</span>}
            <Icon name="chevron" className="hchev" />
          </button>
          {!guest && setup.passkeys && keys.data && (
            <button type="button" className="hrow" onClick={() => setOpen("lock")} data-lock>
              <span className="t">
                <span className="t1">Advanced protection</span>
                <span className="t2">Only your devices can open your accounts</span>
              </span>
              <span className="hdue">{isLocked(keys.data) ? "On" : "Off"}</span>
              <Icon name="chevron" className="hchev" />
            </button>
          )}
        </div>
      </section>

      <section aria-labelledby="h-acc-signin">
        <div className="hsh">
          <h2 id="h-acc-signin">Sign-in</h2>
        </div>
        <div className="slist hcard">
          {setup.password && (
            <button type="button" className="hrow" onClick={() => setOpen("password")} data-password>
              <span className="t">
                <span className="t1">Password</span>
              </span>
              <span className="hdue">Change</span>
              <Icon name="chevron" className="hchev" />
            </button>
          )}
          {setup.second_step && security && (
            <button type="button" className="hrow" onClick={() => setOpen("two-step")} data-two-step>
              <span className="t">
                <span className="t1">Two-step sign-in</span>
                <span className="t2">A code from your phone too</span>
              </span>
              <span className="hdue">{security.twoStep ? "On" : "Off"}</span>
              <Icon name="chevron" className="hchev" />
            </button>
          )}
          {setup.passkeys && security && (
            <button type="button" className="hrow" onClick={() => setOpen("passkeys")} data-passkeys>
              <span className="t">
                <span className="t1">Passkeys</span>
                <span className="t2">Sign in with your face or fingerprint</span>
              </span>
              <span className="hdue">{security.passkeys.length > 0 ? security.passkeys.length : "Add"}</span>
              <Icon name="chevron" className="hchev" />
            </button>
          )}
          <button type="button" className="hrow" onClick={signOut}>
            <span className="t">
              <span className="t1">Sign out</span>
            </span>
          </button>
        </div>
      </section>

      {!guest && (
        <section aria-labelledby="h-acc-servers">
          <div className="hsh">
            <h2 id="h-acc-servers">Other servers</h2>
          </div>
          <div className="slist hcard">
            <a className="hrow" href="/app/servers/add">
              <span className="t">
                <span className="t1">Use another server</span>
              </span>
              {servers.length > 0 && <span className="hdue">{servers.length} added</span>}
              <Icon name="chevron" className="hchev" />
            </a>
            {servers.length > 0 && (
              <button type="button" className="hrow" onClick={() => void signOutEverywhere(signOut)}>
                <span className="t">
                  <span className="t1">Sign out of all servers</span>
                </span>
              </button>
            )}
          </div>
        </section>
      )}

      <DeleteAccount />

      <EditName open={open === "name"} onClose={close} />
      <Dialog title="Blocked people" open={open === "blocked"} onClose={close}>
        {blocked.data ? <BlockedList blocked={blocked.data} /> : blocked.error && <Notice tone="error">{blocked.error}</Notice>}
      </Dialog>
      {setup.password && <ChangePassword open={open === "password"} onClose={close} />}
      {security && <TwoStepDialog open={open === "two-step"} onClose={close} state={security} reload={signIn.reload} />}
      {security && <PasskeysDialog open={open === "passkeys"} onClose={close} state={security} reload={signIn.reload} />}
      {keys.data && <SecretKeyDialog open={open === "lock"} onClose={close} view={keys.data} reload={keys.reload} />}
    </div>
  );
}

/** Who you are: your name and email, and the username people find you by. */
function Profile({ onEdit }: { onEdit: () => void }) {
  const { me } = useReady();
  const toast = useToast();
  const handle = useRef<HTMLElement>(null);
  return (
    <section className="card acc-me" aria-label="You">
      <Avatar id={me.id} name={me.display_name} size="xl" me />
      <div className="t">
        <h2>{me.display_name}</h2>
        <span className="sub">{me.email}</span>
        <span className="acc-find">
          People find you as{" "}
          <code ref={handle} data-handle>
            {me.handle}
          </code>
          <button type="button" className="lnk" onClick={async () => toast((await copyText(me.handle, handle.current)) ? "Username copied." : "Selected. Copy it with your keyboard.")}>
            Copy
          </button>
        </span>
      </div>
      <button type="button" className="b sm tint" onClick={onEdit}>
        Edit name
      </button>
    </section>
  );
}

/** Your name, which people you ask see beside your email. */
function EditName({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { me } = useReady();
  const { reload } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [name, setName] = useState(me.display_name);
  const close = () => {
    setName(me.display_name);
    submit.setError("");
    onClose();
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      await api("/v1/me", "PATCH", { display_name: name.trim() });
      toast("Name changed.");
      await reload();
      onClose();
    });
  };
  return (
    <Dialog title="Your name" open={open} onClose={close}>
      <form className="form" onSubmit={save}>
        <p className="note">People you ask see it beside your email.</p>
        <label className="fld">
          <span>Name</span>
          <input name="display_name" value={name} maxLength={120} required autoFocus onChange={(e) => setName(e.target.value)} />
        </label>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy || !name.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** A new account's first page: its name, and the username it keeps. */
function ChooseUsername() {
  const { me } = useReady();
  const { reload, signOut } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [name, setName] = useState(me.display_name);
  const [handle, setHandle] = useState("");
  const save = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      await api("/v1/me", "PATCH", { display_name: name, handle });
      toast("Welcome to your embassy.");
      await reload();
    });
  };
  return (
    <div className="narrow wide">
      <header className="vh">
        <div>
          <h1>Choose your username</h1>
          <p>People use your username to ask your agent, or you, for access.</p>
        </div>
      </header>
      <form className="pane form account" onSubmit={save} aria-label="Your account">
        <label className="fld">
          <span>Display name</span>
          <input name="display_name" value={name} maxLength={120} required onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="fld">
          <span>Email</span>
          <input value={me.email} readOnly />
        </label>
        <p className="note">People you ask for their data see this address beside your name, so they know it is you.</p>
        <label className="fld">
          <span>Username</span>
          <input
            name="handle"
            value={handle}
            minLength={3}
            maxLength={30}
            pattern="[a-z0-9_]{3,30}"
            autoComplete="username"
            required
            onChange={(e) => setHandle(e.target.value)}
          />
        </label>
        <p className="note">3 to 30 lowercase letters, numbers or underscores. Your username stays fixed so people can find you.</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <button type="submit" className="b primary" disabled={submit.busy}>
            Continue
          </button>
          <button type="button" className="b" onClick={signOut}>
            Sign out
          </button>
        </div>
      </form>
      <p className="note center">You can change your display name later. Your username is permanent.</p>
    </div>
  );
}

/** Whether your own assistants' requests wait for your approval (D150); saved as soon as it changes. */
function OwnAgents() {
  const { me } = useReady();
  const { reload } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  if (me.require_own_agent_approval === undefined) return null;
  const change = (on: boolean) =>
    void submit.run(async () => {
      await api("/v1/me", "PATCH", { require_own_agent_approval: on });
      toast(on ? "Your agents now ask you first." : "Your agents no longer ask you first.");
      await reload();
    });
  return (
    <section aria-labelledby="h-acc-agents">
      <div className="hsh">
        <h2 id="h-acc-agents">Your agents</h2>
      </div>
      <div className="slist hcard">
        <label className="hrow switch">
          <span className="t">
            <span className="t1">Ask before my agents use my data</span>
          </span>
          <input type="checkbox" role="switch" name="require_own_agent_approval" checked={me.require_own_agent_approval} disabled={submit.busy} onChange={(e) => change(e.target.checked)} />
          <i className="sw-ui" aria-hidden="true" />
        </label>
      </div>
      <p className="note acc-note">Your agents ask you once before they first use something, like other people’s do. Permissions you already gave stay until you revoke them.</p>
      <FormError error={submit.error} />
    </section>
  );
}

/** A new password, which signs you out everywhere else, your assistants too (D227). */
function ChangePassword({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const submit = useSubmit();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const close = () => {
    setCurrent("");
    setNext("");
    submit.setError("");
    onClose();
  };
  const change = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      await authSend("/change-password", { currentPassword: current, newPassword: next, revokeOtherSessions: true });
      toast("Password changed. You’re signed out everywhere else, and your assistants will ask you to sign in again.");
      close();
    });
  };
  return (
    <Dialog title="Change password" open={open} onClose={close}>
      <form id="password" className="form" aria-label="Password" onSubmit={change}>
        <label className="fld">
          <span>Current password</span>
          <input name="current" type="password" autoComplete="current-password" required autoFocus value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label className="fld">
          <span>New password</span>
          <input name="next" type="password" autoComplete="new-password" required minLength={10} value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <p className="note">At least 10 characters. Changing it signs you out everywhere else, and your assistants will ask you to sign in again.</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy}>
            Change password
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Deleting your account, at once (D31, D159): typing your username confirms
 * it. The server refuses the only admin's, with words that say what to do.
 */
function DeleteAccount() {
  const { me } = useReady();
  const submit = useSubmit();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const close = () => {
    setOpen(false);
    setTyped("");
    submit.setError("");
  };
  const remove = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      await api("/v1/me", "DELETE");
      // Its sessions are gone with it: start again from the sign-in page,
      // with nothing the app kept left in this browser (D228).
      clearBrowserStorage();
      location.assign("/app/login");
    });
  };
  return (
    <>
      <button type="button" className="pp-end" onClick={() => setOpen(true)}>
        Delete your account
      </button>
      <Dialog title="Delete your account?" open={open} onClose={close}>
        <form className="form" onSubmit={remove}>
          <p>
            It deletes your connected accounts, the permissions you gave and were given, and your own activity, at once. Everyone who uses your data loses access, and your
            agents are signed out. It can’t be undone. Your username stays reserved for 90 days.
          </p>
          <label className="fld">
            <span>
              Type <strong>{me.handle}</strong> to confirm
            </span>
            <input name="confirm_handle" value={typed} autoComplete="off" autoCapitalize="off" spellCheck={false} autoFocus onChange={(e) => setTyped(e.target.value)} />
          </label>
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={close}>
              Cancel
            </button>
            <button type="submit" className="b sm danger" disabled={submit.busy || typed.trim().toLowerCase() !== me.handle}>
              Delete account
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
