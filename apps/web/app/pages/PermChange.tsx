// Changing a permission after it was approved (docs/design/permission-page/spec.md,
// "Change and ask for longer", 2026-10-14). Its terms change only towards less
// access, and only by the owner: share fewer parts, end it sooner, or approve
// each result from now on (`PATCH /v1/grants/{id}`). More, including longer, is
// a new request the owner approves: the holder asks for longer
// (`POST /v1/grants/{id}/extend`), and approving it replaces this permission.
import { useState, type FormEvent } from "react";
import { api } from "../api";
import { day, plural, weekday } from "../format";
import { useSession } from "../session";
import type { Grant, PermissionRequest } from "../types";
import { Dialog, FormError, useSubmit, useToast } from "../ui/bits";

/** "Thu 16 Oct". */
const longDay = (d: Date) => `${weekday(d)} ${day(d)}`;

/** The end of a local day `days` from today, a minute before midnight. */
function endOfDay(days: number, now: Date) {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  d.setHours(23, 59, 0, 0);
  return d;
}

/**
 * The ends offered by End it sooner: those after now and before the current
 * end (any, for a permission with no end date).
 */
export function soonerChoices(current: Date | null, now = new Date()) {
  const offered: [string, number][] = [
    ["End of today", 0],
    ["Tomorrow", 1],
    ["In 3 days", 3],
    ["In a week", 7],
    ["In 30 days", 30],
  ];
  return offered
    .map(([label, days]) => ({ label, at: endOfDay(days, now) }))
    .filter((c) => c.at.getTime() > now.getTime() && (!current || c.at.getTime() < current.getTime()));
}

/** The lengths a holder can ask for, up to the template's longest. */
export function longerChoices(maxDays: number | undefined) {
  return [7, 30, 90].filter((d) => !maxDays || d <= maxDays);
}

/** A local moment in ISO 8601 with the reader's offset, as a date input's end is sent. */
function withOffset(d: Date) {
  const offset = -d.getTimezoneOffset();
  const two = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return (
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:00` +
    `${offset < 0 ? "-" : "+"}${two(offset / 60)}:${two(offset % 60)}`
  );
}

/** One change to the permission, then the page and every list follow. */
function useChange(grantId: string) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const run = (body: Record<string, unknown>, words: string, done: () => void) =>
    void submit.run(async () => {
      await api<Grant>("/v1/grants/" + encodeURIComponent(grantId), "PATCH", body);
      toast(words);
      done();
      changed();
    });
  return { submit, run };
}

/** A part as the editor lists it: its name and the fields it stands for. */
export interface EditablePart {
  label: string;
  fields: string[];
}

/**
 * What they get, as ticks: every part ticked to start. Unticking leaves a
 * part out, the last one stays, and Save is there once one is unticked.
 */
export function PartsDialog({
  open,
  onClose,
  grantId,
  first,
  parts,
  fields,
}: {
  open: boolean;
  onClose: () => void;
  grantId: string;
  first: string;
  parts: EditablePart[];
  /** The permission's returned fields now. */
  fields: string[];
}) {
  const [off, setOff] = useState<string[]>([]);
  const { submit, run } = useChange(grantId);
  const close = () => {
    setOff([]);
    submit.setError("");
    onClose();
  };
  const kept = parts.filter((p) => !off.includes(p.label));
  const save = (e: FormEvent) => {
    e.preventDefault();
    const dropped = new Set(parts.filter((p) => off.includes(p.label)).flatMap((p) => p.fields));
    run({ returned_fields: fields.filter((f) => !dropped.has(f)) }, `${first} now gets less.`, close);
  };
  return (
    <Dialog title={`What ${first} gets`} open={open} onClose={close}>
      <form onSubmit={save} data-parts-editor>
        <fieldset className="pc-ticks">
          <legend className="sr-only">Parts {first} gets</legend>
          {parts.map((p) => {
            const on = !off.includes(p.label);
            return (
              <label key={p.label} className="pc-tick">
                <input
                  type="checkbox"
                  checked={on}
                  // The last part stays: a permission with nothing in it is ended instead.
                  disabled={submit.busy || (on && kept.length === 1)}
                  onChange={(e) => setOff((o) => (e.target.checked ? o.filter((x) => x !== p.label) : [...o, p.label]))}
                  data-part-choice={p.label}
                />
                <span>{p.label}</span>
              </label>
            );
          })}
        </fieldset>
        <p className="note">You can share less. To share more, {first} asks again.</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy || !off.length}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** End it sooner: the ends before the current one, each with its date. */
export function SoonerDialog({ open, onClose, grantId, first, current }: { open: boolean; onClose: () => void; grantId: string; first: string; current: Date | null }) {
  const choices = soonerChoices(current);
  const [picked, setPicked] = useState("");
  const { submit, run } = useChange(grantId);
  const close = () => {
    setPicked("");
    submit.setError("");
    onClose();
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const choice = choices.find((c) => c.label === picked);
    if (!choice) return;
    run({ valid_until: withOffset(choice.at) }, `It now ends ${longDay(choice.at)}.`, close);
  };
  return (
    <Dialog title="End it sooner" open={open} onClose={close}>
      <form onSubmit={save} data-sooner-editor>
        <fieldset className="choices pc-choices">
          <legend className="sr-only">When it ends</legend>
          {choices.map((c) => (
            <label key={c.label} className="choice-row pc-when">
              <input type="radio" name="sooner" value={c.label} checked={picked === c.label} onChange={() => setPicked(c.label)} data-sooner={c.label} />
              <span>
                <b>{c.label}</b>
              </span>
              <span className="pc-date">{longDay(c.at)}</span>
            </label>
          ))}
        </fieldset>
        <p className="note">To give longer, {first} asks for longer.</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy || !picked}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Approve (or, for an action, confirm) each one from now on: the one way Results can change. */
export function ReviewDialog({ open, onClose, grantId, action }: { open: boolean; onClose: () => void; grantId: string; action: boolean }) {
  const { submit, run } = useChange(grantId);
  const verb = action ? "Confirm" : "Approve";
  const close = () => {
    submit.setError("");
    onClose();
  };
  return (
    <Dialog title={`${verb} each one from now on?`} open={open} onClose={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run({ review: true }, `You ${verb.toLowerCase()} each one from now on.`, close);
        }}
        data-review-editor
      >
        <p>{action ? "Each one waits for you to confirm it before it runs." : "Each result waits for you to approve it before it is shared."}</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy}>
            {verb} each one
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Ask the owner for longer: the same request, for the length chosen. */
export function LongerDialog({ open, onClose, grantId, first, maxDays }: { open: boolean; onClose: () => void; grantId: string; first: string; maxDays?: number }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const choices = longerChoices(maxDays);
  const [days, setDays] = useState(0);
  const close = () => {
    setDays(0);
    submit.setError("");
    onClose();
  };
  const send = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      await api<PermissionRequest>("/v1/grants/" + encodeURIComponent(grantId) + "/extend", "POST", { validity_days: days });
      toast(`Asked ${first} for longer.`);
      close();
      changed();
    });
  };
  return (
    <Dialog title={`Ask ${first} for longer`} open={open} onClose={close}>
      <form onSubmit={send} data-longer-editor>
        <fieldset className="choices pc-choices">
          <legend className="sr-only">How long to ask for</legend>
          {choices.map((d) => (
            <label key={d} className="choice-row">
              <input type="radio" name="longer" value={d} checked={days === d} onChange={() => setDays(d)} data-longer={d} />
              <span>
                <b>{plural(d, "day")}</b>
              </span>
            </label>
          ))}
        </fieldset>
        <p className="note">{first} sees the same request, for longer. Until then this one keeps working.</p>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={submit.busy || !days}>
            Send request
          </button>
        </div>
      </form>
    </Dialog>
  );
}
