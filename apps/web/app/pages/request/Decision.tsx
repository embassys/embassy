// Refuse and Approve, with what is still needed or the deadline beside them.
import { useEffect, useRef, type ReactNode } from "react";
import { decideBy } from "../../plain";
import { FormError } from "../../ui/bits";
import { Icon } from "../../ui/icons";
import { appDownloadUrl } from "../Guest";
import type { Sheet } from "./sheet";

/** The decision's buttons. On a phone the bar floats in a capsule on a shelf
 * fixed to the bottom of the screen, and the page reserves its measured
 * height so the last section scrolls clear of it. */
export function DecisionBar({ children, look }: { children: ReactNode; look?: "a" | "b" }) {
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bar.current!;
    const root = document.documentElement;
    const observer = new ResizeObserver(() => root.style.setProperty("--req-bar-h", el.offsetHeight + "px"));
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--req-bar-h");
    };
  }, []);
  return (
    <div className={"req-dock" + (look ? " look-" + look : "")}>
      <div className="req-bar" ref={bar}>
        {children}
      </div>
    </div>
  );
}


/** The decision for the sheet: the deadline, or what is still needed, then Refuse and Approve. */
export function Decision({ s }: { s: Sheet }) {
  const { r, own, needs, inApp, submit, decline, accounts, blocker, scopedAction, approveIds, kind, withPasskey } = s;
  // Approving a send or an add with one account does the first one at once.
  const verb = scopedAction && approveIds.length <= 1 ? (kind === "email" ? "Approve and send" : kind === "event" ? "Approve and add" : "Approve") : own ? "Allow" : "Approve";
  // With advanced protection, the passkey signs it (D202).
  const approve = withPasskey ? `${verb} with passkey` : verb;
  return (
    <DecisionBar look="b">
      {needs ? (
        <p className="hint" role="status" id={inApp ? `in-app-${r.id}` : `blocker-${r.id}`} data-answer-in-app={inApp ? "" : undefined}>
          <Icon name={inApp ? "pin" : "alert"} />
          {needs}
        </p>
      ) : (
        // The deadline sits by the decision it is for.
        <p className="rq-due" data-due>
          <Icon name="clock" />
          {decideBy(r.expires_at)}
        </p>
      )}
      <FormError error={submit.error} />
      <div className="acts pair">
        <button type="button" className="b tint" onClick={decline} disabled={submit.busy}>
          Refuse
        </button>
        {inApp ? (
          <a className="b primary" href={appDownloadUrl()} target="_blank" rel="noopener" aria-describedby={`in-app-${r.id}`}>
            Get the app
          </a>
        ) : (
          /* Without an account it stays, disabled, its reason as its description; the fix is by the reason above. */
          <button type="submit" className="b primary" disabled={submit.busy || !accounts.length} aria-describedby={blocker ? `blocker-${r.id}` : undefined}>
            {approve}
          </button>
        )}
      </div>
    </DecisionBar>
  );
}
