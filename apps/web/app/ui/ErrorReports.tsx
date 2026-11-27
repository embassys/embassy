import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { clearErrors, debugReport, errorRecords, noErrors, subscribeErrors } from "../diagnostics";
import { Dialog } from "./bits";
import { ErrorDetailsButton } from "./ErrorDetailsButton";
import { RequestDiagnostics } from "./RequestDiagnostics";

export function ErrorReports() {
  const records = useSyncExternalStore(subscribeErrors, errorRecords, noErrors); // Embassy (D40): none while the server renders.
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState("");
  const report = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const show = () => { setCopied(""); setOpen(true); };
    window.addEventListener("show-error-details", show);
    return () => window.removeEventListener("show-error-details", show);
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(debugReport());
      setCopied("Error report copied.");
    } catch {
      report.current?.focus();
      report.current?.select();
      setCopied("Report selected. Use Copy to share it.");
    }
  };
  return <>
    {!!records.length && <div className="error-report-trigger"><ErrorDetailsButton /></div>}
    <Dialog title="Error report" open={open} onClose={() => setOpen(false)}>
      <p className="note">Recent failures in this page. Copy the report to help diagnose the issue.</p>
      <div className="acts-row">
        <button type="button" className="b sm primary" onClick={() => void copy()}>Copy error report</button>
        <button type="button" className="b sm quiet" onClick={() => { clearErrors(); setOpen(false); }}>Clear errors</button>
      </div>
      {copied && <p role="status">{copied}</p>}
      {records.map((record, index) => <details className="error-record" key={record.id} open={index === 0}>
        <summary>{record.details.request} · {record.details.time}{record.count > 1 ? ` · ${record.count} occurrences` : ""}</summary>
        <RequestDiagnostics details={record.details} />
      </details>)}
      <label className="fld"><span>Debug report</span>
        <textarea ref={report} readOnly rows={6} value={debugReport()} />
      </label>
    </Dialog>
  </>;
}
