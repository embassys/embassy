// Blocking a person or their server, reporting them to Embassys, and the
// people and servers you blocked (D144).
import { useState, type FormEvent, type ReactNode } from "react";
import { api } from "../api";
import { brand } from "../brand";
import { navigate, paths } from "../router";
import { useLoad, useSession } from "../session";
import { Dialog, FormError, MoreMenu, useSubmit, useToast } from "../ui/bits";

/** Who a dialog is about: their name, and `handle` or `handle@server`. */
export interface BlockTarget {
  name: string;
  handle: string;
  /**
   * The request or permission it came from, on a request's page or a result
   * to check: a report names it instead of the handle, and the server reports
   * the other person on it with what they asked for.
   */
  requestId?: string;
}

/** The server a handle is on, when it is another one. */
export function serverOf(handle: string): string | null {
  const at = handle.indexOf("@");
  return at > 0 ? handle.slice(at + 1) : null;
}

const CATEGORIES = [
  ["spam", "Spam or unwanted requests"],
  ["harassment", "Harassment"],
  ["impersonation", "Pretending to be someone else"],
  ["scam", "A scam or fraud"],
  ["other", "Something else"],
] as const;

/** Blocking stops requests both ways and ends what is between you, without telling them. */
export function BlockDialog({ target, onClose, onBlocked }: { target: BlockTarget | null; onClose: () => void; onBlocked?: () => void }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [whole, setWhole] = useState(false);
  const server = target ? serverOf(target.handle) : null;
  const block = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      if (whole && server) await api("/v1/blocks/servers", "POST", { server });
      else await api("/v1/blocks", "POST", { handle: target!.handle });
      toast(whole && server ? `Everyone on ${server} is blocked.` : `${target!.name} is blocked.`);
      onClose();
      changed();
      onBlocked?.();
    });
  };
  return (
    <Dialog title={`Block ${target?.name ?? ""}?`} open={!!target} onClose={onClose}>
      <form onSubmit={block}>
        <p>
          Neither of you can ask the other for anything. What they can see of yours ends now, and so does anything they asked for. They aren’t told: to them it
          looks as if you aren’t there.
        </p>
        {server && (
          <label className="pc-tick">
            <input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} />
            <span>Block everyone on {server}</span>
          </label>
        )}
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="b sm danger" disabled={submit.busy}>
            Block
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** A report reaches the service that runs the network; the person isn't told who sent it. */
export function ReportDialog({ target, onClose, onBlocked }: { target: BlockTarget | null; onClose: () => void; onBlocked?: () => void }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [category, setCategory] = useState<string>("spam");
  const [note, setNote] = useState("");
  const [block, setBlock] = useState(true);
  const send = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      const about = target!.requestId ? { request_id: target!.requestId } : { handle: target!.handle };
      const sent = await api<{ blocked: boolean }>("/v1/reports", "POST", { ...about, category, note: note.trim() || null, block });
      toast(sent.blocked ? `Reported and blocked ${target!.name}.` : `Reported ${target!.name}. Thank you.`);
      onClose();
      if (sent.blocked) {
        changed();
        onBlocked?.();
      }
    });
  };
  return (
    <Dialog title={`Report ${target?.name ?? ""}`} open={!!target} onClose={onClose}>
      <form onSubmit={send} className="form">
        <p className="note">
          Your report goes to Embassys, who look at servers whose people are reported often. It names {target?.name} and why, never you.
        </p>
        <fieldset className="pc-ticks">
          <legend className="note">What’s wrong?</legend>
          {CATEGORIES.map(([value, label]) => (
            <label className="pc-tick" key={value}>
              <input type="radio" name="category" value={value} checked={category === value} onChange={() => setCategory(value)} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <label className="fld">
          <span>Anything to add (optional)</span>
          <textarea name="note" value={note} maxLength={1000} rows={3} onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className="pc-tick">
          <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} />
          <span>Also block {target?.name}</span>
        </label>
        <FormError error={submit.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="b sm danger" disabled={submit.busy}>
            Send report
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Report and Block on the page of someone's request or of results their agent
 * waits for, as a person's page has them: "Report Kai" in the page's ••• menu
 * beside its title, and "Block Kai" quietly at its foot. A report names the
 * request; blocking, or reporting with Also block, ends the request and
 * leaves the page for Home. Nothing for your own agent's request (D177).
 */
export function useRequestBlocking(target: BlockTarget | null, first: string): { menu: ReactNode; foot: ReactNode; dialogs: ReactNode } {
  const [blocking, setBlocking] = useState<BlockTarget | null>(null);
  const [reporting, setReporting] = useState<BlockTarget | null>(null);
  if (!target) return { menu: null, foot: null, dialogs: null };
  const left = () => navigate(paths.home());
  return {
    menu: <MoreMenu label={"More for " + target.name} items={[{ label: "Report " + first, onSelect: () => setReporting(target) }]} />,
    foot: (
      <p className="rq-quiet">
        <button type="button" className="lnk" onClick={() => setBlocking(target)}>
          Block {first}
        </button>
      </p>
    ),
    dialogs: (
      <>
        <BlockDialog target={blocking} onClose={() => setBlocking(null)} onBlocked={left} />
        <ReportDialog target={reporting} onClose={() => setReporting(null)} onBlocked={left} />
      </>
    ),
  };
}

export interface Blocked {
  people: { id: string; handle: string; display_name: string }[];
  servers: { server: string }[];
}

/** The people and servers you blocked. */
export function useBlocked() {
  return useLoad(async (): Promise<Blocked> => {
    const [people, servers] = await Promise.all([api<Blocked["people"]>("/v1/blocks"), api<{ servers: Blocked["servers"] }>("/v1/blocks/servers")]);
    return { people, servers: servers.servers };
  }, []);
}

/** The people and servers you blocked, each with Unblock. Unblocking restores nothing. */
export function BlockedList({ blocked }: { blocked: Blocked }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const unblock = (path: string, name: string) =>
    void submit.run(async () => {
      await api(path, "DELETE");
      toast(`${name} is unblocked. Nothing that ended comes back.`);
      changed();
    });
  if (blocked.people.length === 0 && blocked.servers.length === 0) return <p className="note">You haven’t blocked anyone. Block someone from their page in {brand().name}.</p>;
  return (
    <>
      <div className="slist hcard blocked" aria-label="Blocked">
        {blocked.people.map((p) => (
          <div key={p.id} className="hrow">
            <span className="t">
              <span className="t1">{p.display_name}</span>
              <span className="t2">@{p.handle}</span>
            </span>
            <button type="button" className="b sm" disabled={submit.busy} onClick={() => unblock("/v1/blocks/" + p.id, p.display_name)}>
              Unblock
            </button>
          </div>
        ))}
        {blocked.servers.map(({ server }) => (
          <div key={server} className="hrow">
            <span className="t">
              <span className="t1">Everyone on {server}</span>
            </span>
            <button type="button" className="b sm" disabled={submit.busy} onClick={() => unblock("/v1/blocks/servers/" + encodeURIComponent(server), server)}>
              Unblock
            </button>
          </div>
        ))}
      </div>
      <FormError error={submit.error} />
    </>
  );
}
