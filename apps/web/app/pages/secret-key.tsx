// Locking your accounts on the account page (D201): a secret key made and
// shown here once, this browser's passkey as the first device, then the
// lock. Once locked, another browser joins with the secret key typed in, or
// asks a device the person already has, which approves it with the code
// this browser shows (D206).
// What the browser does with the keys is in `../keys.ts`.
import { useEffect, useState, type FormEvent } from "react";
import { useLoad } from "../data";
import { api } from "../api";
import {
  addThisBrowser,
  approveJoin,
  askedHere,
  askToJoin,
  codeOf,
  endJoin,
  formatSecret,
  joinedHere,
  keysView,
  makeSecret,
  replaceSecret,
  setUpSecret,
  type Join,
  type KeysView,
  type Secret,
} from "../keys";
import { useReady } from "../session";
import { copyText, Dialog, FormError, useToast } from "../ui/bits";
import { deviceName, QrCode, SignInAgain, useChange } from "./sign-in-security";

/** The person's root and devices, or null on another server's page. */
export function useKeys() {
  return useLoad(keysView, []);
}

/** Whether the person's accounts are locked, for the account page's row. */
export const isLocked = (view: KeysView | undefined) => Boolean(view?.root?.locked_at);

export function SecretKeyDialog({ open, onClose, view, reload }: { open: boolean; onClose: () => void; view: KeysView; reload: () => void }) {
  const { me } = useReady();
  const toast = useToast();
  const change = useChange();
  const [secret, setSecret] = useState<Secret | null>(null);
  const [saved, setSaved] = useState(false);
  const [typed, setTyped] = useState("");
  const close = () => {
    setSecret(null);
    setSaved(false);
    setTyped("");
    change.reset();
    onClose();
  };
  const start = () => void makeSecret().then(setSecret);
  const lock = () =>
    void change.run(async () => {
      await setUpSecret(me.id, secret!, deviceName());
      toast("Advanced protection is on.");
      reload();
      close();
    });
  // Set up before, but not locked yet.
  const lockNow = () =>
    void change.run(async () => {
      await api("/v1/keys/lock", "POST", {});
      toast("Advanced protection is on.");
      reload();
      close();
    });
  const add = (e: FormEvent) => {
    e.preventDefault();
    void change.run(async () => {
      await addThisBrowser(me.id, typed, deviceName());
      toast("This browser can unlock your accounts now.");
      reload();
      close();
    });
  };
  // This browser's own ask to join, while it waits for another device (D206).
  const asked = view.join && askedHere(view.join) ? view.join : null;
  const [code, setCode] = useState("");
  useEffect(() => {
    if (asked) void codeOf(me.id, asked).then(setCode);
  }, [asked?.credential_id, me.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    if (joinedHere(view)) {
      toast("This browser can unlock your accounts now.");
      close();
      return;
    }
    if (!asked) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  const ask = () =>
    void change.run(async () => {
      await askToJoin(deviceName());
      reload();
    });
  const cancelAsk = () =>
    void change.run(async () => {
      await endJoin();
      reload();
    });
  // A new secret key once the old one may have been seen (D207).
  const replace = () =>
    void change.run(async () => {
      await replaceSecret(me.id, secret!);
      toast("Your new secret key is on. The old one no longer works.");
      reload();
      close();
    });
  const removeDevice = (id: string) =>
    void change.run(async () => {
      await api(`/v1/keys/devices/${id}`, "DELETE");
      reload();
    });
  const errors = (
    <>
      {change.stale && <SignInAgain />}
      <FormError error={change.error} />
    </>
  );
  const actions = (button: React.ReactNode) => (
    <div className="acts-row">
      <span className="sp" />
      <button type="button" className="b sm quiet" onClick={close}>
        Cancel
      </button>
      {button}
    </div>
  );
  let body: React.ReactNode;
  if (secret) {
    const shown = formatSecret(secret);
    body = (
      <div className="form">
        <p>
          {view.root?.locked_at ? "Your new secret key." : "Your secret key."} Save it somewhere safe, like a password manager. It’s shown only now.
        </p>
        <p className="secret-key" aria-label="Your secret key">
          {shown.split("-").map((group, i) => (
            <span key={i}>{group}</span>
          ))}
        </p>
        <QrCode text={shown} />
        <button type="button" className="b sm" onClick={(event) => void copyText(shown, event.currentTarget).then(() => toast("Secret key copied."))}>
          Copy secret key
        </button>
        <p className="note">If you lose every device, this key is the only way back in to your accounts.</p>
        <label className="inline-check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I saved my secret key
        </label>
        {errors}
        {view.root?.locked_at && <p className="note">Your old secret key stops working once you replace it.</p>}
        {actions(
          view.root?.locked_at ? (
            <button type="button" className="b sm primary" disabled={change.busy || !saved} onClick={replace}>
              Replace with passkey
            </button>
          ) : (
            <button type="button" className="b sm primary" disabled={change.busy || !saved} onClick={lock}>
              Turn on with passkey
            </button>
          ),
        )}
      </div>
    );
  }
  else if (view.root?.locked_at && asked)
    body = (
      <div className="form" data-join-waiting>
        <p>On a device you set up before, open Embassy and approve this browser with this code:</p>
        <p className="secret-key join-code" aria-label="Code to type on your other device">
          <span>{code.slice(0, 3)}</span>
          <span>{code.slice(3)}</span>
        </p>
        <p className="note">Waiting for your other device…</p>
        {errors}
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" disabled={change.busy} onClick={cancelAsk}>
            Stop asking
          </button>
          <button type="button" className="b sm" onClick={close}>
            Close
          </button>
        </div>
      </div>
    );
  else if (view.root?.locked_at)
    body = (
      <form className="form" aria-label="Add this browser" onSubmit={add}>
        <p>On. Your accounts open only on your devices, and for the agents you approve with one of them.</p>
        <div className="slist hcard" aria-label="Your devices">
          {view.devices.map((device) => (
            <div key={device.id} className="hrow">
              <span className="t">
                <span className="t1">{device.name}</span>
              </span>
              <button type="button" className="b sm" disabled={change.busy} onClick={() => removeDevice(device.id)}>
                Remove
              </button>
            </div>
          ))}
        </div>
        <p className="note">
          Lost a device? Remove it. Someone saw your secret key?{" "}
          <button type="button" className="lnk" disabled={change.busy} onClick={start}>
            Get a new one
          </button>
          .
        </p>
        <label className="fld">
          <span>Your secret key</span>
          <input name="secret" autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX-…" required value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
        <p className="note">
          Type it to unlock on this browser too, or{" "}
          <button type="button" className="lnk" disabled={change.busy} onClick={ask}>
            approve it from another device
          </button>
          .
        </p>
        {errors}
        {actions(
          <button type="submit" className="b sm primary" disabled={change.busy || !typed.trim()}>
            Add this browser
          </button>,
        )}
      </form>
    );
  else
    body = (
      <div className="form">
        <p>Only your devices, and the agents you approve with one, can open your connected accounts. Not even this server can.</p>
        <p className="note">You get a secret key to save. It unlocks a new device if you lose this one.</p>
        {errors}
        {actions(
          view.root ? (
            <button type="button" className="b sm primary" disabled={change.busy} onClick={lockNow}>
              Turn on now
            </button>
          ) : (
            <button type="button" className="b sm primary" disabled={change.busy} onClick={start}>
              Get a secret key
            </button>
          ),
        )}
      </div>
    );
  return (
    <Dialog title="Advanced protection" open={open} onClose={close}>
      {body}
    </Dialog>
  );
}

/**
 * Approving a browser or phone that asks to join, on a device the person
 * already has (D206): they type the code it shows, and this device's passkey
 * passes the secret key on to it.
 */
export function ApproveJoinDialog({ open, join, onClose, done }: { open: boolean; join: Join; onClose: () => void; done: () => void }) {
  const { me } = useReady();
  const toast = useToast();
  const change = useChange();
  const [typed, setTyped] = useState("");
  const close = () => {
    setTyped("");
    change.reset();
    onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void change.run(async () => {
      await approveJoin(me.id, join, typed);
      toast(`${join.name} can unlock your accounts now.`);
      done();
      close();
    });
  };
  return (
    <Dialog title={`Approve ${join.name}`} open={open} onClose={close}>
      <form className="form" aria-label="Approve new device" onSubmit={submit}>
        <label className="fld">
          <span>Code shown on {join.name}</span>
          <input
            className="join-code-input"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="000 000"
            required
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              change.reset();
            }}
          />
        </label>
        <p className="note">It can then unlock your accounts, like this device.</p>
        {change.stale && <SignInAgain />}
        <FormError error={change.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={change.busy || typed.replace(/\D/g, "").length !== 6}>
            Approve with passkey
          </button>
        </div>
      </form>
    </Dialog>
  );
}
