import { useSyncExternalStore } from "react";
import { errorRecords, noErrors, subscribeErrors } from "../diagnostics";

export function ErrorDetailsButton({ className = "b sm" }: { className?: string }) {
  const records = useSyncExternalStore(subscribeErrors, errorRecords, noErrors); // Embassy (D40): none while the server renders.
  if (!records.length) return null;
  return <button type="button" className={className}
    onClick={() => window.dispatchEvent(new Event("show-error-details"))}>
    Error details
  </button>;
}
