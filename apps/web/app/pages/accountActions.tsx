// Disconnect, retry cleanup, reconnect and remove one of your accounts, and
// rename a location device: the confirmations Connectors and an
// account's own page share, in the same words. Disconnect may take every
// service on one sign-in at once.
import { brand } from "../brand";
import { useState, type FormEvent } from "react";
import { api } from "../api";
import { num, plural } from "../format";
import { joinAnd } from "../plain";
import { useSession } from "../session";
import { isLocationDevice, type Connection } from "../types";
import { Dialog, FormError, useSubmit, useToast } from "../ui/bits";
import { ConnectButton } from "./RequestCard";
import { covers, type Perm } from "./model";

export type AccountAction = "disconnect" | "cleanup" | "reconnect" | "remove";

/** A page at a provider that cannot revoke the app's access, where the owner removes it (S40). */
type AccessPage = { label: string; url: string };

/** Where the owner still has to remove the app's access, or nothing. */
const removeThere = (pages?: AccessPage[]) =>
  pages?.length
    ? " The provider keeps its consent until you remove it there: " +
      joinAnd(pages.map((p) => `${p.url.replace(/^https:\/\//, "")} for ${p.label}`)) +
      "."
    : "";

/**
 * `ask(kind, account)` opens that confirmation, `ask("disconnect", account,
 * services)` disconnects every service of a sign-in, `ask("reconnect",
 * account, services)` reconnects each of them in turn, and `rename(device)` the
 * rename dialog; render `dialogs` once on the page. `perms` says what removing
 * an account ends; `onRemoved` runs after a removal succeeds.
 */
export function useAccountActions({ perms, onRemoved }: { perms?: Perm[]; onRemoved?: () => void }) {
  const { changed } = useSession();
  const toast = useToast();
  const act = useSubmit();
  const [confirm, setConfirm] = useState<null | { kind: AccountAction; target: Connection; all?: Connection[] }>(null);
  // A location device's name is its owner's; renaming changes only the label.
  const [renaming, setRenaming] = useState<Connection | null>(null);
  const [newName, setNewName] = useState("");

  const ask = (kind: AccountAction, target: Connection, all?: Connection[]) => {
    act.setError("");
    setConfirm({ kind, target, all: all && all.length > 1 ? all : undefined });
  };
  const rename = (device: Connection) => {
    act.setError("");
    setNewName(device.external_account_label);
    setRenaming(device);
  };

  const run = () =>
    void act.run(async () => {
      const c = confirm!;
      if (c.kind === "remove") {
        const r = await api<{ grants_narrowed?: number; provider_access_pages?: AccessPage[] }>(
          "/v1/connections/" + c.target.id + "/remove",
          "POST",
          {},
        );
        const kept = r?.grants_narrowed ?? 0;
        toast("Account removed." + (kept > 0 ? " " + keepsOthers(kept) : "") + removeThere(r?.provider_access_pages));
        setConfirm(null);
        onRemoved?.();
      } else {
        // Every service of a sign-in in turn; the last answer says how the provider took it.
        let r: { cleanup_pending: boolean; provider_revoked: boolean; provider_access_pages?: AccessPage[] } = {
          cleanup_pending: false,
          provider_revoked: false,
        };
        for (const one of c.all ?? [c.target]) r = await api<typeof r>("/v1/connections/" + one.id, "DELETE");
        toast(
          r.cleanup_pending
            ? "Access stopped. Provider cleanup is pending. Use Retry cleanup to finish."
            : r.provider_revoked
              ? "Disconnected and provider access revoked."
              : r.provider_access_pages?.length
                ? "Disconnected." + removeThere(r.provider_access_pages)
                : "Disconnected. Check the provider’s connected-app settings to remove any remaining consent.",
        );
        setConfirm(null);
      }
      changed();
    });

  const save = (e: FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      const name = newName.trim().replace(/\s+/g, " ");
      if (!name || name.length > 60) throw Error("Give the device a name of up to 60 characters.");
      await api<Connection>("/v1/connections/" + renaming!.id, "PATCH", { label: name });
      toast("Device renamed.");
      setRenaming(null);
      changed();
    });
  };

  const target = confirm?.target;
  const dialogs = (
    <>
      <Dialog
        title={
          !confirm || !target
            ? ""
            : confirm.kind === "cleanup"
              ? "Retry provider cleanup?"
              : confirm.kind === "reconnect"
                ? "Reconnect this account?"
                : confirm.kind === "remove"
                  ? `Remove ${target.external_account_label}?`
                  : confirm.all
                    ? `Disconnect ${target.external_account_label}?`
                    : `Disconnect ${target.connector_display_name}?`
        }
        open={!!confirm}
        onClose={() => setConfirm(null)}
      >
        {confirm && target && (
          <div className="form">
            <p>
              {confirm.kind === "cleanup"
                ? "Access has already stopped. This retries removing the connection at the provider."
                : confirm.kind === "reconnect"
                  ? confirm.all
                    ? `Sign in to the same account to resume its permissions. ${joinAnd(confirm.all.map((c) => c.connector_display_name))} reconnect one after another, so the provider asks for each. A different account needs its own approvals.`
                    : "Sign in to the same account to resume its permissions. A different account needs its own approvals."
                  : confirm.kind === "remove" && isLocationDevice(target.connector_slug)
                    ? "This device stops answering location requests, and the permissions that use it end. You can connect it again from the Embassys app on it. Activity keeps its history."
                    : confirm.kind === "remove"
                      ? `${brand().name}’s access is removed at the provider and the account is deleted from ${brand().name}. Requests and share links that use it end. Activity keeps its history.`
                      : confirm.all
                        ? `${joinAnd(confirm.all.map((c) => c.connector_display_name))} stop straight away and your permissions are kept. They resume when you connect this account again. To end a permission for good, end it in You share. To stop just one service, open it.`
                        : "Access stops straight away and your permissions are kept. They resume if the same account reconnects. To end a permission for good, end it in You share."}
            </p>
            {confirm.kind === "remove" && perms && <RemoveImpact id={target.id} perms={perms} />}
            <FormError error={act.error} />
            <div className="acts-row">
              <span className="sp" />
              <button type="button" className="b sm quiet" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              {confirm.kind === "reconnect" ? (
                // Every service of the sign-in that needs it, one after another.
                <ConnectButton slug={target.connector_slug} then={(confirm.all ?? []).filter((x) => x.id !== target.id).map((x) => x.connector_slug)} label="Reconnect" />
              ) : (
                <button type="button" className="b sm danger" onClick={run} disabled={act.busy}>
                  {confirm.kind === "cleanup" ? "Retry cleanup" : confirm.kind === "remove" ? "Remove" : "Disconnect"}
                </button>
              )}
            </div>
          </div>
        )}
      </Dialog>
      <Dialog title="Rename this device" open={!!renaming} onClose={() => setRenaming(null)}>
        {renaming && (
          <form className="form" onSubmit={save}>
            <label className="fld">
              <span>Name</span>
              <input name="device_name" value={newName} maxLength={60} autoFocus onChange={(e) => setNewName(e.target.value)} />
            </label>
            <p className="note">Only you see this name, to tell your devices apart.</p>
            <FormError error={act.error} />
            <div className="acts-row">
              <span className="sp" />
              <button type="button" className="b sm quiet" onClick={() => setRenaming(null)}>
                Cancel
              </button>
              <button type="submit" className="b sm primary" disabled={act.busy || !newName.trim()}>
                Save
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </>
  );
  return { ask, rename, dialogs };
}

/** "2 permissions keep their other accounts." */
const keepsOthers = (n: number) => (n === 1 ? "1 permission keeps its other accounts." : `${num(n)} permissions keep their other accounts.`);

/**
 * What removing an account does to the permissions using it (D83): one that
 * reads only this account ends; one that also reads others just drops it.
 * From the loaded permissions, live ones only.
 */
function RemoveImpact({ id, perms }: { id: string; perms: Perm[] }) {
  const ending = new Set<string>();
  let narrowed = 0;
  for (const p of perms) {
    if (p.state === "ended" || !covers(p, id)) continue;
    if (p.accounts.length > 1) narrowed++;
    else ending.add(p.person.id);
  }
  return (
    <p data-remove-impact>
      {ending.size > 0 && <>Access ends for {plural(ending.size, "person", "people")}. </>}
      {narrowed > 0 && <>{keepsOthers(narrowed)} </>}
      {ending.size > 0 ? "You can connect it again later, but people will need to ask again for what ended." : "You can connect it again later."}
    </p>
  );
}
