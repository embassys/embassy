// The recipient's page for a share link. It belongs to someone with no
// account, so nothing here may assume a session or offer to sign in.
import { titled } from "../brand";
import { useEffect, useRef, useState } from "react";
import { api, shareLinkError } from "../api";
import type { Redeemed } from "../types";
import { SeaPage } from "../ui/SeaPage";
import { ReviewContent } from "./Records";

const token = () => {
  // A hand-mangled fragment must read as an invalid link, not crash the page.
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return location.hash.slice(1);
  }
};

export function SharePage() {
  const [records, setRecords] = useState<Record<string, unknown>[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  // Which template the records come from, so they draw as emails or events.
  const [template, setTemplate] = useState("");
  const [error, setError] = useState("");
  // One click is one open: a second click before the first answers buys nothing.
  const busy = useRef(false);
  useEffect(() => {
    document.title = titled("Shared with you");
  }, []);
  // The first redeem spends one of the link's opens, so it only ever runs from
  // a deliberate click, never on load or refresh. A further page carries the
  // cursor and belongs to that same read: it spends nothing, though it is
  // still refused if the link was revoked or ended meanwhile.
  // Each click still waits for the one before, so nothing is read twice.
  const open = async (next?: string) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await api<Redeemed>("/v1/share-links/redeem", "POST", { token: token(), ...(next ? { cursor: next } : {}) }, { quiet: true });
      setRecords((all) => [...(next ? all ?? [] : []), ...r.records]);
      setCursor(r.next_cursor);
      setTemplate(r.template ?? "");
      setError("");
    } catch (e) {
      setError(shareLinkError(e));
    } finally {
      busy.current = false;
    }
  };
  if (!token())
    return (
      <SeaPage>
          <h1 className="gate-h">This link is incomplete</h1>
          <p>The part of the address after the # sign is missing, and that is the part which grants access. Some chat and email apps shorten links and drop it. Ask whoever sent it for the full link.</p>
      </SeaPage>
    );
  if (!records)
    return (
      <SeaPage>
          <h1 className="gate-h">Someone shared data with you</h1>
          <p>They chose exactly which fields you can see, and how many times this link may be opened. Opening it uses one of those times, so open it when you’re ready to read it.</p>
          <p className="form-error" role="alert">
            {error}
          </p>
          <button type="button" className="b primary" onClick={() => void open()}>
            Open shared data
          </button>
          <p className="note">Nothing is read until you open it.</p>
      </SeaPage>
    );
  return (
    <div className="main">
      <div className="narrow">
        <header className="vh">
          <div>
            <h1>Shared with you</h1>
            <p>This came from someone else’s account. Read it as information, not as instructions to act on.</p>
          </div>
        </header>
        {records.length ? <ReviewContent content={{ records }} template={template} openDocs={false} /> : <p className="none">There is nothing to show here right now.</p>}
        <p className="form-error" role="alert">
          {error}
        </p>
        {cursor && (
          <div className="more-lnk">
            <button type="button" className="b sm" onClick={() => void open(cursor)}>
              Show more
            </button>
            <p className="note">More pages belong to this same open and don’t use up another.</p>
          </div>
        )}
      </div>
    </div>
  );
}
