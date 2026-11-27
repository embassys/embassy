import type { RequestDetails } from "../diagnostics";

export function RequestDiagnostics({ details }: { details: RequestDetails }) {
  const fields = [
    ["Request", details.request],
    ["Failed during", details.phase],
    ["HTTP status", details.status === undefined
      ? ["Browser", "Connection callback", "Login callback"].includes(details.phase) ? "No API response" : "No HTTP response received"
      : `${details.status} ${details.status_text || ""}`.trim()],
    ["Reported failure status", details.reported_status?.toString()],
    ["Error type", details.error],
    ["Exact error", details.message],
    ["Browser stack", details.stack],
    ["Server error", details.server_error],
    ["Server reason", details.server_reason],
    ["Server message", details.server_message],
    ["Server details", details.server_details],
    ["Response body error", details.body_error],
    ["Response URL", details.response_url],
    ["Content type", details.content_type],
    ["Request ID", details.request_id],
    ["Trace ID", details.trace_id],
    ["Time (UTC)", details.time],
    ["Elapsed", `${details.elapsed_ms} ms`],
    ["Page", details.page],
    ["Browser reports online", details.online ? "Yes" : "No"],
  ];
  return <section className="request-diagnostics" aria-label="Error details">
    <h2>Error details</h2>
    <dl>{fields.filter(([, value]) => value !== undefined && value !== "").map(([label, value]) =>
      <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </section>;
}
