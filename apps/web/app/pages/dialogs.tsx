// Ending access and private nicknames.
import { brand } from "../brand";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";
import { num, plural } from "../format";
import { useSession } from "../session";
import { Dialog, FormError, useSubmit, useToast } from "../ui/bits";
import type { Dir, Perm } from "./model";

export interface EndTarget {
  grant_id: string;
  person: string;
  template: string;
  /** Your own assistants' use of your own data, which only ends out loud. */
  self?: boolean;
}

/** People named in a confirmation before "and N other people". */
const LISTED = 50;

export const endTarget =(p: Perm): EndTarget => ({ grant_id: p.g.grant_id, person: p.person.display_name, template: p.g.template_name, self: p.self });

/** Ending access is final: the owner and the requester can both end it. */
export function EndAccess({
  perms,
  dir,
  onClose,
  onEnded,
  title: heading,
}: {
  perms: EndTarget[] | null;
  dir: Dir;
  onClose: () => void;
  onEnded?: () => void;
  /** For several people at once, which are then listed by name. */
  title?: string;
}) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const many = (perms?.length ?? 0) > 1;
  const who = perms?.[0]?.person ?? "";
  const people = [...new Set((perms ?? []).map((p) => p.person))];
  if (people.length > 1 && perms)
    return (
      <Dialog title={heading ?? `End access for ${num(people.length)} people?`} open onClose={onClose}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit.run(async () => {
              for (const p of perms) await api("/v1/grants/" + p.grant_id + "/revoke", "POST", { reason: `Ended from the ${brand().name} app` });
              toast(`Access ended for ${num(people.length)} people. Future uses will be refused.`);
              onClose();
              changed();
              onEnded?.();
            });
          }}
        >
          <p>They lose this straight away. Any of them can ask again later.</p>
          <ul className="end-list">
            {people.slice(0, LISTED).map((name) => (
              <li key={name}>{name}</li>
            ))}
            {people.length > LISTED && <li>and {plural(people.length - LISTED, "other person", "other people")}</li>}
          </ul>
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={onClose}>
              Keep access
            </button>
            <button type="submit" className="b sm danger" disabled={submit.busy}>
              End access
            </button>
          </div>
        </form>
      </Dialog>
    );
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      for (const p of perms ?? [])
        await api("/v1/grants/" + p.grant_id + "/revoke", "POST", { reason: `Ended from the ${brand().name} app` });
      toast(many ? "Access ended. Future uses will be refused." : "Access ended. Future uses will be refused.");
      onClose();
      changed();
      onEnded?.();
    });
  };
  // One permission given to someone else can also end without them being told (D141).
  const one = perms?.length === 1 ? perms[0] : undefined;
  const canQuiet = dir === "out" && !!one && !one.self;
  const endQuietly = () =>
    void submit.run(async () => {
      await api("/v1/grants/" + one!.grant_id + "/end-quietly", "POST", {});
      toast("Access ended quietly.");
      onClose();
      changed();
      onEnded?.();
    });
  const title = dir === "out" ? (many ? `End all access for ${who}?` : "End access?") : "Stop using this?";
  return (
    <Dialog title={title} open={!!perms} onClose={onClose}>
      <form onSubmit={confirm}>
        <p>
          {dir === "out"
            ? many
              ? `${who} loses ${num(perms!.length)} permissions straight away. They can ask again later.`
              : `${who} loses this access straight away. They can ask again later.`
            : "None of your agents can use it after this. To use it again, ask for it again."}
        </p>
        {canQuiet && (
          <p className="note" data-end-quietly-note>
            To end it quietly instead, {who} isn’t told or notified: to them it looks as if it ran out.
          </p>
        )}
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={onClose}>
            Keep access
          </button>
          {canQuiet && (
            <button type="button" className="b sm" disabled={submit.busy} onClick={endQuietly} data-end-quietly>
              End quietly
            </button>
          )}
          <button type="submit" className="b sm danger" disabled={submit.busy}>
            {dir === "out" ? "End access" : "Stop using it"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** A name only you see, for a person or a saved link. */
export function NicknameDialog({ target, onClose }: { target: null | { kind: "person" | "link"; id: string; current: string }; onClose: () => void }) {
  const { changed } = useSession();
  const submit = useSubmit();
  const [value, setValue] = useState("");
  useEffect(() => setValue(target?.current ?? ""), [target]);
  const save = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      const t = target!;
      await api(t.kind === "person" ? "/v1/access/nicknames/" + t.id : "/v1/saved-links/" + t.id, t.kind === "person" ? "PUT" : "PATCH", {
        nickname: value.trim() || null,
      });
      onClose();
      changed();
    });
  };
  return (
    <Dialog title="Private nickname" open={!!target} onClose={onClose}>
      <form onSubmit={save} className="form">
        <p className="note">Only you and your agents use this name. If two share a nickname, your agent asks which one you mean.</p>
        <label className="fld">
          <span>Nickname</span>
          <input name="nickname" value={value} maxLength={120} onChange={(e) => setValue(e.target.value)} autoFocus />
        </label>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
