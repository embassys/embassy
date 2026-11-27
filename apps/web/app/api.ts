// The app's one HTTP client: same-origin JSON calls (the server checks each
// change's Origin, so there is no token to send), retries, error reports and the plain-language messages shown for
// API failures. Every page calls the server through `api()`; only Better
// Auth's `/api/auth/*` endpoints are fetched directly (`start/signin.tsx`).
import { recordError, safeErrorDetails, errorInfo, requestDetails, RequestError, type RequestDetails } from "./diagnostics";
import { appFetch } from "../start/context";
import { brand } from "./brand";
import { activeServer, borrowSession, onServerInUse } from "./servers";

const errors = {
  connection_required:
    "This connection attempt expired or is no longer available. Start a new connection.",
  connection_rejected:
    "The provider could not complete this connection. Start a new connection and try again.",
  upstream_request_invalid:
    "Something went wrong on our side while connecting this account. Please try again later.",
  reauth_required: "Reconnect this account to continue.",
  // Reconnecting reuses the account's record and keeps its end date; removing
  // it and connecting again does not.
  connector_expired: "This account's access period has ended. Remove it and connect it again, or choose another account.",
  account_identity_scope_missing:
    "This connection is not set up to confirm which account you chose. We've been notified; please try again later.",
  review_content_changed:
    "These results have changed. Ask your agent to run the request again for a new review.",
  review_expired: "This review expired. Ask your agent to run the request again.",
  action_payload_unavailable:
    "This proposed action is no longer available. Ask your agent to request permission again.",
  temporarily_unavailable: "The provider is temporarily unavailable. Please try again later.",
  session_expired: "Your session expired. Sign in again to continue.",
  handshake_unknown: "This connection attempt expired. Start a new connection.",
  // Google lets a person untick mail or calendar access and still finish.
  insufficient_upstream_permissions:
    "You didn’t allow access to this account on the sign-in screen. Connect it again and leave every box ticked.",
  user_inactive: "This account is inactive. Contact your administrator.",
  approval_expired: "This approval expired. Connect your agent again, then refresh this page.",
  connection_owner_mismatch:
    "This connection was started by a different account. Sign in to the original account and try again.",
  connector_not_configured: "This service is not ready to connect yet. Contact your administrator.",
  provider_configuration_error: "This service is temporarily unavailable. Contact your administrator.",
  request_not_pending: "This request has already been decided. Refresh to see its current status.",
  connection_not_active: "Reconnect this account before approving access.",
  login_failed: "Sign-in could not be completed. Please try again.",
  invalid_return_path: "Please sign in from this page.",
  rate_limited: "There have been too many requests. Please try again later.",
  identity_refresh_unavailable: "Account details cannot be refreshed for this service yet.",
  // Embassy: the server's admin turns a service off for the whole server (D43).
  integration_disabled: "This server’s admin has turned this service off.",
  // A share link is held by someone with no account and no support channel, so
  // each of these has to say what to do next on its own.
  link_not_found:
    "This link is not valid. It may have been revoked, or the address may be incomplete.",
  link_exhausted:
    "This link has already been opened the maximum number of times its owner allowed.",
  link_expired: "This link has expired. Ask its owner for a new one.",
  client_address_unknown:
    "We could not tell where this request came from, so we did not open the link. Try again in a normal browser window.",
  // Saving a link someone shared with you: "Please refresh and try again"
  // cannot help with a mistyped link, so each says what to fix.
  share_link_invalid:
    "This isn’t a {brand} share link from this site. Paste the whole link you were sent, including the part after #.",
  share_link_not_found: "No share link matches this. Check it was copied in full, or ask whoever sent it to send it again.",
  // Which accounts a permission covers (D83).
  account_choice_required: "Keep at least one account. To stop sharing entirely, end this permission.",
  link_accounts_fixed: "A share link reads only the account it was made for.",
  own_agent_accounts_follow_settings: "Your own permission covers all your accounts of its kind. To keep an agent to some of them, choose its accounts under Your agents.",
  // Allowed on some of your accounts only, on one of your own permissions (`PUT /v1/grants/{id}/assistants/{credential}`).
  assistant_accounts_invalid: "Choose at least one of the accounts this permission covers.",
  permission_inactive: "This permission has ended. Refresh to see its current status.",
  connector_reauth_required: "Sign in to that account again before adding it.",
  connector_not_found: "That account is no longer connected. Refresh and try again.",
  too_many_accounts: "A permission can cover up to ten accounts.",
  immediate_action_one_account: "An action that runs now can use only one account. Choose one.",
  permission_not_eligible: "One of these permissions can’t take this account any more. Refresh and try again.",
  // One of your assistants, or one of your accounts, that has gone meanwhile.
  credential_not_found: "This agent is no longer connected. Refresh to see your agents.",
  connection_not_found: "That account is no longer connected. Refresh and try again.",
  // A guest (answering through an invite email's link) reached beyond the
  // routes a guest may call. The app hides those places, so this means a
  // page asked for something a guest cannot have.
  account_required: "Create an account with your email address to do this.",
  // An invite email's link (`/app/guest#…`) that has expired, or whose
  // account has been created since.
  guest_link_invalid: "This link has expired or the account has been created. Sign in, or open the newest email from {brand}.",
} satisfies Record<string, string>;

/** The same messages, looked up by a code the server sent. */
const byCode: Record<string, string | undefined> = errors;

// A share link that can no longer be opened, in words about the link: for the
// share page and the saved-link form. These codes mean something else on a
// person's permission (`grant_revoked`), so only those two pages read them so.
const linkReasons: Record<string, string> = {
  grant_revoked: "Its owner has ended this link. Ask them for a new one if you still need it.",
  grant_expired: "This link has ended. Ask its owner for a new one.",
  grant_suspended: "This link is paused for now. Try again later.",
  grant_not_yet_valid: "This link can’t be used yet. Its owner set a later start.",
  link_exhausted: errors.link_exhausted,
  permission_exhausted: errors.link_exhausted,
};

/**
 * Why a shared link could not be saved, in words about the link, for the
 * reasons saving and checking a link give. Some
 * of these codes mean something else elsewhere (`grant_revoked` on a person's
 * permission, `target_not_found` for a username), so they are read this way
 * only on the saved-link form. Null for anything else, which keeps the
 * shared message.
 */
const savedLinkReasons: Record<string, string> = {
  share_link_invalid: errors.share_link_invalid,
  share_link_not_found: errors.share_link_not_found,
  ...linkReasons,
  target_not_found: "This link’s owner isn’t available to share with you.",
};

export function savedLinkError(error: unknown): string | null {
  const text = error instanceof APIError && error.reason ? savedLinkReasons[error.reason] : undefined;
  return text ? branded(text) : null;
}

/**
 * Why the share page could not open a link, in words about the link: "Please
 * refresh and try again" cannot help with a revoked one. Anything else keeps
 * the shared message.
 */
export function shareLinkError(error: unknown): string {
  const reason = error instanceof APIError ? error.reason?.split(":")[0] : undefined;
  return (reason && linkReasons[reason]) || (error as Error).message;
}

/** A message with the deployment's name in place of `{brand}`. */
const branded = (text: string) => text.replaceAll("{brand}", brand().name);

/** The message for a code, by its full reason or the part before `:`. */
function errorText(code: string | undefined): string | undefined {
  if (!code) return undefined;
  const text = byCode[code] ?? byCode[code.split(":")[0] ?? ""];
  return text === undefined ? undefined : branded(text);
}

export const noticeText = (code: string) => errorText(code) ?? errors.login_failed;

/** An error answer in the server's envelope: `{error, reason, message, trace_id, details}`. */
interface ErrorBody {
  reason?: string;
  error?: string;
  message?: string;
  details?: unknown;
}

export class APIError extends Error {
  status: number;
  reason?: string;
  /**
   * The body's `details`, such as the permission a 410 `request_approved`
   * names or the setup guide's step to redo.
   */
  server: Record<string, unknown> = {};
  readonly details?: RequestDetails;
  constructor(
    status: number,
    body: ErrorBody,
    details?: RequestDetails,
    /** Show the server's own `message`: Embassy's routes write theirs for people. */
    serverMessage = false,
  ) {
    super(
      (serverMessage && typeof body.message === "string" && body.message) ||
        errorText(body.reason) ||
        errorText(body.error) ||
        (status === 401
          ? errors.session_expired
          : "We could not complete that action. Please refresh and try again."),
    );
    this.status = status;
    this.reason = body.reason;
    this.details = details;
    if (body.details && typeof body.details === "object") this.server = body.details as Record<string, unknown>;
    this.name = "APIError";
  }
}

/**
 * Whether this session is a guest's: someone answering requests sent to their
 * email address through the invite's link, without an account (`me.guest`),
 * who may call only the routes a guest can use. Kept in the browser only; the
 * server renders for many people at once, so route loaders read it from the
 * session query instead (`start/queries.ts`).
 */
let guest = false;
export const setGuest = (value: boolean) => {
  if (typeof window !== "undefined") guest = value;
};
/** In the browser only; on the server, always false. */
export const isGuest = () => guest;

// Notified on every 401, so the app can fall back to the sign-in screen.
let onUnauthorized: (message: string) => void = () => {};
export const whenUnauthorized = (handler: (message: string) => void) => {
  onUnauthorized = handler;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Embassy's addition (D40): while the server renders a page, the call goes to
// the server's own handler as the visitor instead of over the network. With
// another server in use (D152), its API goes there instead, with the session
// this tab holds for it in a header and never a cookie; without one it is
// signed out there.
async function send(path: string, method: string, body: unknown) {
  const other = activeServer();
  if (other && onServerInUse(path)) {
    const token = typeof window === "undefined" ? null : await borrowSession(other);
    if (!token) return Response.json({ error: "unauthorized", reason: "session_expired" }, { status: 401 });
    return fetch(other + path, {
      method,
      credentials: "omit",
      headers: {
        Accept: "application/json",
        "X-Envoy-Mobile-Session": token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  return appFetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

/** Record each failed attempt, including reads that recover. */
async function attempt(path: string, method: string, body: unknown, quiet: boolean, expected: number[] = []) {
  const started = performance.now();
  let response: Response;
  try {
    response = await send(path, method, body);
  } catch (error) {
    const details = { ...requestDetails(path, method, started), ...errorInfo(error) };
    recordError(details);
    throw new RequestError(details);
  }
  let data;
  let bodyError: string | undefined;
  try {
    data = response.status === 204 ? null : await response.json();
  } catch (error) {
    const info = errorInfo(error);
    if (response.ok) {
      const details = { ...requestDetails(path, method, started, response), ...info, phase: "Response body" as const };
      recordError(details);
      throw new RequestError(details);
    }
    bodyError = `${info.error}: ${info.message}`;
  }
  let details: RequestDetails | undefined;
  if (!response.ok) {
    details = {
      ...requestDetails(path, method, started, response),
      phase: "HTTP response",
      error: "APIError",
      message: `${response.status} ${response.statusText}`.trim(),
      server_error: typeof data?.error === "string" ? data.error : undefined,
      server_reason: typeof data?.reason === "string" ? data.reason : undefined,
      server_message: typeof data?.message === "string" ? data.message : undefined,
      ...(typeof data?.trace_id === "string" ? { trace_id: data.trace_id } : {}),
      server_details: data?.details ? JSON.stringify(safeErrorDetails(data.details), null, 2) : undefined,
      body_error: bodyError,
    };
    // A signed-out answer the caller handles (`quiet`) is sign-in discovery, not a failure.
    // So are statuses the caller expects, such as an older server's 404 for a newer endpoint.
    if (!(response.status === 401 && quiet) && !expected.includes(response.status))
      recordError(details);
  }
  return { response, data, details };
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export interface Options {
  /** A 401 is the caller's to handle: the app does not fall back to the sign-in screen. */
  quiet?: boolean;
  /** Failure statuses the caller handles itself, left out of the error report. */
  expected?: number[];
  /** A refusal shows the server's own message (Embassy's routes), not the app's for its reason. */
  serverMessage?: boolean;
}

async function call(path: string, method: Method, body: unknown, { quiet = false, expected = [], serverMessage = false }: Options) {
  let result;
  try {
    result = await attempt(path, method, body, quiet, expected);
  } catch (error) {
    // Keep the existing read recovery; response-body errors are not retried.
    if (method !== "GET" || !(error instanceof RequestError) || error.details.phase !== "Request") throw error;
    await wait(400);
    result = await attempt(path, method, body, quiet, expected);
  }
  if (method === "GET" && [502, 503, 504].includes(result.response.status)) {
    await wait(400);
    result = await attempt(path, method, body, quiet, expected);
  }
  if (!result.response.ok) {
    const error = new APIError(result.response.status, result.data || {}, result.details, serverMessage);
    if (result.response.status === 401 && !quiet) onUnauthorized(error.message);
    throw error;
  }
  return result;
}

export async function api<T = unknown>(path: string, method: Method = "GET", body?: unknown, options: Options = {}): Promise<T> {
  return (await call(path, method, body, options)).data as T;
}

/** One page of a list, with the paging the server sends in its headers. */
export interface Page<T> {
  items: T[];
  /** `X-Next-Cursor`: present only when there is more. */
  next: string | null;
  /** `X-Total-Count`, or null from a server that does not send it. */
  total: number | null;
}

/**
 * A list whose body stays a bare array while paging travels in headers. An
 * older server sends neither header, so `next` and `total` are then null and
 * the caller makes do with what it has.
 */
export async function apiPage<T>(path: string, options: Options = {}): Promise<Page<T>> {
  const { response, data } = await call(path, "GET", undefined, options);
  const total = response.headers.get("X-Total-Count");
  return {
    items: Array.isArray(data) ? (data as T[]) : [],
    next: response.headers.get("X-Next-Cursor") || null,
    total: total !== null && total.trim() !== "" && Number.isFinite(Number(total)) ? Number(total) : null,
  };
}

/** `path` with `cursor` added to its query, when there is one. */
export const withCursor = (path: string, cursor: string | null | undefined) =>
  cursor ? path + (path.includes("?") ? "&" : "?") + "cursor=" + encodeURIComponent(cursor) : path;

/** Every page of a header-paged list, following `X-Next-Cursor` up to a cap. */
export async function allPages<T>(path: string, cap = 10) {
  const items: T[] = [];
  let cursor: string | null = null;
  let total: number | null = null;
  for (let page = 0; page < cap; page++) {
    const r: Page<T> = await apiPage<T>(withCursor(path, cursor));
    items.push(...r.items);
    total ??= r.total;
    cursor = r.next;
    if (!cursor) break;
  }
  return { items, total: total ?? items.length, complete: !cursor };
}

export const query = (params: Record<string, string | number | boolean | null | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? "?" + s : "";
};

/** Every page of /v1/access for a role, up to a safety cap. */
export async function allAccess(role: "owner" | "requester") {
  const grants = [] as import("./types").AccessGrant[];
  const saved = [] as import("./types").SavedLink[];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const r: import("./types").AccessPage = await api(
      "/v1/access" + query({ role, limit: 100, cursor }),
    );
    grants.push(...r.grants);
    saved.push(...r.saved_links);
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  return { grants, saved, complete: !cursor };
}
