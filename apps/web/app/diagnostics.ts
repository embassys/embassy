/** Request diagnostics without credentials, query strings or request payloads. */
export interface RequestDetails {
  request: string;
  phase: "Request" | "Response body" | "HTTP response" | "Browser" | "Connection callback" | "Login callback";
  error: string;
  message: string;
  time: string;
  elapsed_ms: number;
  page: string;
  online: boolean;
  status?: number;
  status_text?: string;
  reported_status?: number;
  response_url?: string;
  content_type?: string;
  request_id?: string;
  server_error?: string;
  server_reason?: string;
  server_message?: string;
  server_details?: string;
  trace_id?: string;
  body_error?: string;
  stack?: string;
}

export const errorInfo = (error: unknown) => error instanceof Error
  ? { error: error.name, message: error.message,
      stack: error.stack?.replace(/https?:\/\/[^\s)]+/g, (url) => {
        try { const parsed = new URL(url); return parsed.origin + parsed.pathname; } catch { return "[URL]"; }
      }).slice(0, 20000) }
  : { error: typeof error, message: String(error) };

// Embassy's addition (D40): the server renders pages too, where there is no
// page address and no error log; what it records stays out of every page.
const browser = typeof window !== "undefined";
const ORIGIN = "http://server.invalid";

export function requestDetails(path: string, method: string, started: number, response?: Response): RequestDetails {
  return {
    request: `${method} ${new URL(path, browser ? location.origin : ORIGIN).pathname}`,
    phase: "Request",
    error: "",
    message: "",
    time: new Date().toISOString(),
    elapsed_ms: Math.round(performance.now() - started),
    page: browser ? location.pathname : "",
    online: browser ? navigator.onLine : true,
    ...(response ? {
      status: response.status,
      status_text: response.statusText,
      response_url: response.url ? new URL(response.url).origin + new URL(response.url).pathname : undefined,
      content_type: response.headers.get("content-type") ?? undefined,
      request_id: response.headers.get("x-request-id") ?? undefined,
      trace_id: response.headers.get("x-trace-id") ?? undefined,
    } : {}),
  };
}

export class RequestError extends Error {
  readonly details: RequestDetails;
  constructor(details: RequestDetails) {
    super(details.message);
    this.details = details;
    this.name = details.error;
  }
}

export interface ErrorRecord {
  id: number;
  count: number;
  last_seen: string;
  details: RequestDetails;
}

// Page-memory only. Callback failures can be recorded before React mounts.
let records: ErrorRecord[] = [];
let sequence = 0;
const listeners = new Set<() => void>();
export const errorRecords = () => records;
/** Embassy (D40): what the server renders, and what the page shows until it takes over. */
const NONE: ErrorRecord[] = [];
export const noErrors = () => NONE;
export function subscribeErrors(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function clearErrors() {
  records = [];
  listeners.forEach((listener) => listener());
}
export function recordError(details: RequestDetails) {
  if (!browser) return;
  const same = (r: ErrorRecord) => r.details.request === details.request &&
    r.details.phase === details.phase && r.details.error === details.error &&
    r.details.status === details.status && r.details.message === details.message &&
    r.details.server_reason === details.server_reason;
  const previous = records.find(same);
  records = [{ id: ++sequence, count: (previous?.count ?? 0) + 1,
    last_seen: details.time, details }, ...records.filter((r) => !same(r))].slice(0, 10);
  listeners.forEach((listener) => listener());
}

export function recordBrowserError(error: unknown, phase: "Browser" | "Connection callback" = "Browser") {
  if (error instanceof RequestError || (error && typeof error === "object" && "details" in error)) return;
  if (!browser) return;
  recordError({ ...requestDetails(location.pathname, "PAGE", performance.now()), ...errorInfo(error), phase });
}

/** Error-envelope details are public, but redact credential fields defensively. */
export function safeErrorDetails(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => safeErrorDetails(v, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).slice(0, 30).map(([key, v]) => [key,
      /token|secret|password|cookie|authorization|code|state|session_uri|verifier/i.test(key)
        ? "[redacted]" : safeErrorDetails(v, depth + 1)]));
  if (typeof value === "string") return value.slice(0, 4000);
  return value;
}

export function debugReport() {
  if (!browser) return ""; // Embassy (D40): nothing to report while the server renders.
  return JSON.stringify({ origin: location.origin, page: location.pathname,
    browser: navigator.userAgent, errors: records }, null, 2);
}

export function installBrowserDiagnostics() {
  window.addEventListener("error", (event) => {
    if (event.error) recordBrowserError(event.error);
  });
  window.addEventListener("unhandledrejection", (event) => recordBrowserError(event.reason));
}
