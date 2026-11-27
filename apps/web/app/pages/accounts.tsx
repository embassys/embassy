// Which of the owner's accounts a permission covers (D83): the tick list the
// request and permission pages share, the permission page's Accounts
// section, and the prompt after connecting another account of a type that
// people already have permissions for.
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { capability, firstName, num, plural, possessive } from "../format";
import { joinAnd } from "../plain";
import { useSession } from "../session";
import { canApproveWith, coveredIds, isConnected, needsReconnect, serves, type AccountCandidate, type Connection, type Grant } from "../types";
import { Dialog, FormError, useSubmit, useToast } from "../ui/bits";
import { AccountTile } from "../ui/entities";
import type { Perm } from "./model";

export interface AccountOption {
  id: string;
  label: string;
  /** A quiet word after the label, such as "Sign in again". */
  note?: string;
  /** The account's service, to draw its tile before the address. */
  slug?: string;
  name?: string;
}

/**
 * The owner's accounts an approval or a permission can use: connected, of the
 * type (or a device calendar serving its template), on a backend approvals bind to.
 */
export const usableAccounts = (connections: Connection[], slug: string, templateRef: string) =>
  connections.filter((c) => serves(c, slug, templateRef) && isConnected(c) && canApproveWith(c));

/**
 * A tick per account, long addresses ending in an ellipsis. With `lockLast`
 * the last ticked account cannot be unticked, and `lockedNote` says why.
 */
export function AccountChecklist({
  options,
  chosen,
  onChange,
  legend,
  lockLast = false,
  lockedNote,
  disabled = false,
}: {
  options: AccountOption[];
  chosen: string[];
  onChange: (ids: string[]) => void;
  legend: string;
  lockLast?: boolean;
  lockedNote?: string;
  disabled?: boolean;
}) {
  const noteId = "acct-locked-note";
  return (
    <fieldset className="acct-list" data-account-list>
      <legend className="sr-only">{legend}</legend>
      {options.map((o) => {
        const on = chosen.includes(o.id);
        const locked = lockLast && on && chosen.length === 1;
        return (
          <label key={o.id} className={"acct-opt" + (locked ? " locked" : "") + (on ? "" : " off") + (o.slug ? " tiled" : "")} data-account-option={o.id}>
            <input
              type="checkbox"
              name="connection_ids"
              value={o.id}
              checked={on}
              disabled={disabled || locked}
              aria-describedby={locked && lockedNote ? noteId : undefined}
              // Keep the options' order, whatever order they were ticked in.
              onChange={(e) => onChange(options.map((x) => x.id).filter((id) => (id === o.id ? e.target.checked : chosen.includes(id))))}
            />
            {o.slug && <AccountTile slug={o.slug} name={o.name ?? o.slug} />}
            <span className="acct-t">
              <b title={o.label}>{o.label}</b>
              {o.note && <small>{o.note}</small>}
            </span>
          </label>
        );
      })}
      {lockLast && chosen.length === 1 && lockedNote && (
        <p className="acct-note" id={noteId}>
          {lockedNote}
        </p>
      )}
    </fieldset>
  );
}

/**
 * The permission page's accounts, for the owner. A permission of your own
 * assistant's, or one that has ended, is listed without ticks; so is one
 * with no other account to choose.
 */
export function PermissionAccounts({
  perm,
  connections,
  mutation,
  onlyEditable = false,
  embedded = false,
}: {
  perm: Perm;
  connections: Connection[];
  mutation: boolean;
  onlyEditable?: boolean;
  /** Opened from the accounts row of the permission page's card: no heading or card of its own. */
  embedded?: boolean;
}) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const g = perm.g;
  const listed = perm.accounts.map((a) => a.id);
  // What a save just stored, until the permission is fetched again: until then
  // `perm` still has the accounts from before it, and a box ticked meanwhile
  // would read as no change and then be cleared by the fetch.
  const [saved, setSaved] = useState<string[] | null>(null);
  useEffect(() => setSaved(null), [listed.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const covered = saved ?? listed;
  // Covered accounts stay listed whatever their state, so they can be removed;
  // others only while they could be added.
  const options: AccountOption[] = useMemo(() => {
    const usable = usableAccounts(connections, g.connector, g.template);
    const list: AccountOption[] = perm.accounts.map((a) => ({
      id: a.id,
      label: a.label || a.connection?.external_account_label || "Account",
      slug: embedded ? (a.connection?.connector_slug ?? g.connector) : undefined,
      name: a.connection?.connector_display_name,
      note: a.connection && needsReconnect(a.connection) ? "Sign in again" : a.connection && !isConnected(a.connection) ? "Not connected" : undefined,
    }));
    for (const c of usable) if (!listed.includes(c.id)) list.push({ id: c.id, label: c.external_account_label, slug: embedded ? c.connector_slug : undefined, name: c.connector_display_name });
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connections, g.grant_id, listed.join()]);
  const [chosen, setChosen] = useState<string[]>(covered);
  const [confirming, setConfirming] = useState(false);
  // A save (or another tab's) brings new covered accounts: start again from them.
  useEffect(() => setChosen(covered), [covered.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const own = g.requester.id === g.owner.id;
  const ended = perm.state === "ended";
  const other = perm.person.display_name;
  const editable = !own && !ended && options.length > 1;
  const added = chosen.filter((id) => !covered.includes(id));
  const removed = covered.filter((id) => !chosen.includes(id));
  const dirty = added.length > 0 || removed.length > 0;
  const labelOf = (id: string) => options.find((o) => o.id === id)?.label ?? "an account";

  const save = () =>
    void submit.run(async () => {
      if (!chosen.length) throw Error("Keep at least one account. To stop sharing entirely, end this permission.");
      const updated = await api<Grant>("/v1/grants/" + g.grant_id + "/accounts", "PUT", { connection_ids: chosen });
      setSaved(coveredIds(updated));
      setConfirming(false);
      toast(
        added.length && !removed.length
          ? `${possessive(firstName(other))} agent can now use ${joinAnd(added.map(labelOf))}.`
          : removed.length && !added.length
            ? `${joinAnd(removed.map(labelOf))} removed. It isn’t read for ${firstName(other)} any more.`
            : "Accounts updated.",
      );
      changed();
    });

  // The permission page names its accounts at the top; this section is then only for changing them.
  if ((!perm.accounts.length || onlyEditable || embedded) && !editable) return null;
  const Wrap = embedded ? "div" : "section";
  return (
    <Wrap aria-labelledby={embedded ? undefined : "h-accounts"} aria-label={embedded ? "Accounts" : undefined} data-perm-accounts>
      {!embedded && (
        <div className="sh">
          <h3 id="h-accounts">{perm.accounts.length > 1 || editable ? "Accounts" : "Account"}</h3>
        </div>
      )}
      <div className={embedded ? "acct-card bare" : "grp acct-card"}>
        {editable ? (
          <AccountChecklist
            options={options}
            chosen={chosen}
            onChange={setChosen}
            legend={`Which of your ${capability(g.connector).toLowerCase()} accounts ${other} can use`}
            lockLast
            lockedNote="A permission needs at least one account. To stop sharing entirely, end this permission."
            disabled={submit.busy}
          />
        ) : (
          <ul className="acct-read" data-account-labels>
            {perm.accounts.map((a) => (
              <li key={a.id} title={a.label}>
                {a.label || "Account"}
              </li>
            ))}
          </ul>
        )}
      </div>
      {own ? (
        <p className="perm-check muted">Your agent covers every account it’s allowed on.</p>
      ) : editable && mutation && chosen.length > 1 ? (
        <p className="perm-check muted">With more than one account, the agent has to say which one to use each time.</p>
      ) : null}
      {editable && dirty && (
        <div className="acct-save">
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={() => setChosen(covered)} disabled={submit.busy}>
              Cancel
            </button>
            <button type="button" className="b sm primary" onClick={() => (added.length ? setConfirming(true) : save())} disabled={submit.busy || !chosen.length} data-save-accounts>
              Save
            </button>
          </div>
        </div>
      )}
      <Dialog
        title={`Let ${possessive(firstName(other))} agent use ${added.length === 1 ? labelOf(added[0]!) : num(added.length) + " more accounts"}?`}
        open={confirming}
        onClose={() => setConfirming(false)}
      >
        <div className="form" data-widen-confirm>
          <p>
            This widens what {other} can see: their agent can also read {joinAnd(added.map(labelOf))}, within the same limits. It’s noted in Activity.
          </p>
          {mutation && chosen.length > 1 && <p className="note">With more than one account, the agent has to say which one to use each time.</p>}
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button type="button" className="b sm primary" onClick={save} disabled={submit.busy}>
              {added.length === 1 ? "Add it" : `Add ${num(added.length)}`}
            </button>
          </div>
        </div>
      </Dialog>
    </Wrap>
  );
}

/** Permissions on the prompt's list before "Show more". */
const PROMPT_SHOWN = 8;

/**
 * After connecting an account: other people's live permissions of its type
 * that could read it too. One step adds it to all of them; "Choose…" lists
 * them, none ticked, to pick some; "Not now" leaves everything as it is.
 * Mounted once the callback has verified the account.
 */
export function NewAccountPrompt({ connection }: { connection: Connection }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [candidates, setCandidates] = useState<AccountCandidate[] | null>(null);
  const [open, setOpen] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [shown, setShown] = useState(PROMPT_SHOWN);
  const [q, setQ] = useState("");
  useEffect(() => {
    let current = true;
    // Nothing to offer is the usual answer; a failure only means no prompt.
    api<AccountCandidate[]>("/v1/connections/" + encodeURIComponent(connection.id) + "/permissions", "GET", undefined, { quiet: true, expected: [404, 405, 422] }).then(
      (list) => {
        if (!current || !Array.isArray(list) || !list.length) return;
        setCandidates(list);
        setOpen(true);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [connection.id]);

  const list = candidates ?? [];
  const n = list.length;
  const people = new Set(list.map((c) => c.requester.id)).size;
  const needle = q.trim().toLowerCase();
  // Grouped by person, people in the order of their newest permission.
  const groups = useMemo(() => {
    const byPerson = new Map<string, { name: string; handle: string; items: AccountCandidate[] }>();
    for (const c of list) {
      if (needle && ![c.requester.display_name, c.requester.handle, c.template_name].some((s) => s.toLowerCase().includes(needle))) continue;
      const g = byPerson.get(c.requester.id);
      if (g) g.items.push(c);
      else byPerson.set(c.requester.id, { name: c.requester.display_name, handle: c.requester.handle, items: [c] });
    }
    return [...byPerson.entries()];
  }, [list, needle]);
  const kind = capability(connection.connector_slug).toLowerCase();
  const label = connection.external_account_label;

  const add = (body: { all: true } | { grant_ids: string[] }) =>
    void submit.run(async () => {
      const r = await api<{ added: string[]; count: number }>("/v1/connections/" + encodeURIComponent(connection.id) + "/permissions", "POST", body);
      setOpen(false);
      toast(r.count ? `Added to ${plural(r.count, "permission")}.` : "Nothing was added.");
      changed();
    });

  if (!candidates) return null;
  // Rows shown so far, counted across people, so a long list stays short.
  let budget = shown;
  const visible = groups
    .map(([id, g]) => {
      const items = g.items.slice(0, Math.max(0, budget));
      budget -= items.length;
      return [id, { ...g, items }] as const;
    })
    .filter(([, g]) => g.items.length);
  const total = groups.reduce((s, [, g]) => s + g.items.length, 0);
  return (
    <Dialog title={`Add ${label} to your ${kind} permissions?`} open={open} onClose={() => setOpen(false)}>
      <div className="form new-acct" data-new-account-prompt={connection.id}>
        <p>
          {people === 1 ? "One person has" : `${num(people)} people have`} {n === 1 ? "a permission" : `${num(n)} permissions`} for your {kind}. Adding {label} lets{" "}
          {people === 1 ? "their agent" : "their agents"} read it too, within the same limits.
        </p>
        {!choosing ? (
          <>
            <FormError error={submit.error} />
            <div className="acts-row">
              <button type="button" className="b sm quiet" onClick={() => setOpen(false)} disabled={submit.busy}>
                Not now
              </button>
              <span className="sp" />
              <button type="button" className="b sm" onClick={() => setChoosing(true)} disabled={submit.busy} data-choose>
                Choose…
              </button>
              <button type="button" className="b sm primary" onClick={() => add({ all: true })} disabled={submit.busy} data-add-all autoFocus>
                {n === 1 ? "Add to it" : `Add to all ${num(n)}`}
              </button>
            </div>
          </>
        ) : (
          <>
            {n > PROMPT_SHOWN && (
              <label className="search">
                <span className="sr-only">Filter by person or permission</span>
                <input type="search" placeholder="Filter by person or permission" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
              </label>
            )}
            <div className="new-acct-list" role="group" aria-label="Permissions to add it to">
              {visible.map(([id, g]) => (
                <fieldset key={id} className="acct-list">
                  <legend className="new-acct-who" title={g.name}>
                    {g.name}
                  </legend>
                  {g.items.map((c) => {
                    const on = picked.includes(c.grant_id);
                    return (
                      <label key={c.grant_id} className={"acct-opt" + (on ? "" : " off")} data-candidate={c.grant_id}>
                        <input
                          type="checkbox"
                          value={c.grant_id}
                          checked={on}
                          onChange={(e) => setPicked(e.target.checked ? [...picked, c.grant_id] : picked.filter((x) => x !== c.grant_id))}
                          aria-label={`${c.template_name} for ${g.name}`}
                        />
                        <span className="acct-t">
                          <b title={c.template_name}>{c.template_name}</b>
                          {c.accounts.length > 0 && <small title={c.accounts.join(", ")}>From {joinAnd(c.accounts)}</small>}
                        </span>
                      </label>
                    );
                  })}
                </fieldset>
              ))}
              {!visible.length && <p className="note">Nothing matches.</p>}
            </div>
            {total > shown && (
              <button type="button" className="lnk" onClick={() => setShown(shown + 50)}>
                Show {num(Math.min(50, total - shown))} more
              </button>
            )}
            <FormError error={submit.error} />
            <div className="acts-row">
              <button type="button" className="b sm quiet" onClick={() => setOpen(false)} disabled={submit.busy}>
                Not now
              </button>
              <span className="sp" />
              <button type="button" className="b sm primary" onClick={() => add({ grant_ids: picked })} disabled={submit.busy || !picked.length} data-add-selected>
                {picked.length ? `Add to ${plural(picked.length, "selected permission", "selected permissions")}` : "Add to selected"}
              </button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
