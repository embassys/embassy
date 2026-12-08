// Embassy's addition (D152): other servers this browser signs in to from
// here. This server keeps only their addresses and which one is in use, in
// cookies the page's Content Security Policy is made from; each server's
// session stays in the browser tab, never on this server and never on disk
// past the tab (sessionStorage), and is lent to this site's other open tabs.

export interface Servers {
  /** Other servers' origins, newest first. */
  servers: string[];
  /** The one in use, or null for this server. */
  active: string | null;
}

function initialServers(): Servers {
  if (typeof document === "undefined") return { servers: [], active: null };
  const raw = document.querySelector('meta[name="embassy-servers"]')?.getAttribute("content");
  if (!raw) return { servers: [], active: null };
  try {
    const parsed = JSON.parse(raw) as Partial<Servers>;
    return {
      servers: Array.isArray(parsed.servers) ? parsed.servers : [],
      active: typeof parsed.active === "string" ? parsed.active : null,
    };
  } catch {
    return { servers: [], active: null };
  }
}

let known: Servers = initialServers();

/** In the browser, what the page was rendered with and what has changed since. */
export const setServers = (servers: Servers) => {
  if (typeof window !== "undefined") known = servers;
};

/** The other servers this browser signs in to. */
export const otherServers = (): string[] => known.servers;

/** The other server in use, or null for this server. */
export const activeServer = (): string | null => known.active;

/** A server's name in the app: its host, never a name it chose for itself. */
export const serverLabel = (origin: string) => origin.replace(/^https:\/\//, "");

/** The paths the app calls on the server in use; every other one is this server's own. */
export const onServerInUse = (path: string) =>
  path.startsWith("/v1/") || path === "/app/api/setup" || path.startsWith("/app/api/requests/");

const local = async <T>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data?.message === "string" ? data.message : "That didn’t work. Please try again.");
  return data as T;
};

/** Names another server, so the next page may call it; its origin, or the server's refusal. */
export const addServer = (address: string) => local<Servers>("/app/api/servers", { address });

/** Uses `origin`, or this server with null, from the next page on. */
export const chooseServer = (origin: string | null) => local<Servers>("/app/api/servers/active", { origin });

/** Forgets `origin` after signing out there. */
export const forgetServer = (origin: string) => local<Servers>("/app/api/servers/remove", { origin });

// Each server's session, in this tab, with when it ends.
const SESSION = "embassy.server-session:";
interface Held {
  token: string;
  until: number;
}

function read(origin: string): Held | null {
  try {
    const held = JSON.parse(sessionStorage.getItem(SESSION + origin) || "null") as Held | null;
    return held && typeof held.token === "string" && held.until > Date.now() ? held : null;
  } catch {
    return null;
  }
}

/** The session this tab holds for `origin`, if it has one that hasn't ended. */
export const sessionFor = (origin: string) => read(origin)?.token ?? null;

/** Keeps a server's session in this tab; each use keeps it longer there, so `until` is a guess that errs short. */
export function keepSession(origin: string, token: string, seconds: number) {
  try {
    sessionStorage.setItem(SESSION + origin, JSON.stringify({ token, until: Date.now() + seconds * 1000 }));
  } catch {
    // Without storage the session lasts as long as the page.
  }
}

export function dropSession(origin: string) {
  try {
    sessionStorage.removeItem(SESSION + origin);
  } catch {
    // Nothing kept.
  }
  channel()?.postMessage({ kind: "dropped", origin });
}

// This site's other open tabs lend a session they hold, so a new tab needn't sign in again.
let opened: BroadcastChannel | null | undefined;
function channel(): BroadcastChannel | null {
  if (opened !== undefined) return opened;
  opened = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("embassy-servers");
  opened?.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as { kind?: string; origin?: string; held?: Held };
    if (typeof data?.origin !== "string") return;
    if (data.kind === "ask") {
      const held = read(data.origin);
      if (held) opened?.postMessage({ kind: "lend", origin: data.origin, held });
    } else if (data.kind === "dropped") {
      try {
        sessionStorage.removeItem(SESSION + data.origin);
      } catch {
        // Nothing kept.
      }
    }
  });
  return opened;
}

/** A session for `origin` from this tab, else from another open tab within a moment, else null. */
export async function borrowSession(origin: string): Promise<string | null> {
  const own = sessionFor(origin);
  const tabs = channel();
  if (own || !tabs) return own;
  return new Promise((resolve) => {
    const done = (token: string | null) => {
      tabs.removeEventListener("message", lent);
      clearTimeout(timer);
      resolve(token);
    };
    const lent = (event: MessageEvent) => {
      const data = event.data as { kind?: string; origin?: string; held?: Held };
      if (data?.kind !== "lend" || data.origin !== origin || !data.held || data.held.until <= Date.now()) return;
      keepSession(origin, data.held.token, (data.held.until - Date.now()) / 1000);
      done(data.held.token);
    };
    const timer = setTimeout(() => done(null), 300);
    tabs.addEventListener("message", lent);
    tabs.postMessage({ kind: "ask", origin });
  });
}

// Signing in there: the phone apps' sign-in, back to this site's own page (D152).
const PENDING = "embassy.server-sign-in";
interface Pending {
  origin: string;
  state: string;
  verifier: string;
  next: string;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const random = (size: number) => b64url(crypto.getRandomValues(new Uint8Array(size)));

/** The page that signs in to `origin`, coming back to `next` here. */
export const signInPath = (origin: string, next = "/app/home") =>
  "/app/servers/connect?" + new URLSearchParams({ server: origin, next }).toString();

/**
 * Starts signing in on `origin`'s own pages; the browser leaves for them.
 * Refuses a server that isn't Embassy's or doesn't let this web app sign in.
 */
export async function startSignIn(origin: string, next: string, screenHint: "sign-in" | "sign-up" = "sign-in") {
  const handshake = await fetch(origin + "/.well-known/embassys-tenant", { credentials: "omit" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (!handshake || typeof handshake.protocol !== "string" || !handshake.protocol.startsWith("embassys-tenant/"))
    throw new Error("That address isn’t an Embassy server.");
  if (handshake.public_url !== origin) throw new Error("That server says it lives at another address.");
  const verifier = random(48);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = random(32);
  const response = await fetch(origin + "/auth/mobile/start", {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ challenge, state, platform: "web", web_app: location.origin, screen_hint: screenHint }),
  }).catch(() => null);
  const body = await response?.json().catch(() => null);
  if (!response?.ok || typeof body?.authorization_url !== "string") {
    throw new Error(
      body?.reason === "unsupported_platform"
        ? "That server doesn’t let this web app sign in. Open the server’s own address instead."
        : "That server didn’t answer. Check the address and try again.",
    );
  }
  sessionStorage.setItem(PENDING, JSON.stringify({ origin, state, verifier, next } satisfies Pending));
  location.assign(body.authorization_url);
}

/**
 * Back from signing in there: checks the code is from the server this tab
 * asked (`state`, and `iss`, RFC 9207), trades it for the session, and uses
 * that server. The page to open next.
 */
export async function finishSignIn(query: URLSearchParams): Promise<string> {
  let pending: Pending | null = null;
  try {
    pending = JSON.parse(sessionStorage.getItem(PENDING) || "null");
    sessionStorage.removeItem(PENDING);
  } catch {
    pending = null;
  }
  const code = query.get("code");
  if (!pending || !code || query.get("state") !== pending.state || query.get("iss") !== pending.origin)
    throw new Error("This sign-in didn’t start here, or it took too long. Try again.");
  const response = await fetch(pending.origin + "/auth/mobile/exchange", {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ code, verifier: pending.verifier }),
  }).catch(() => null);
  const body = await response?.json().catch(() => null);
  if (!response?.ok || typeof body?.session_token !== "string")
    throw new Error("The sign-in couldn’t be completed. Try again.");
  keepSession(pending.origin, body.session_token, Number(body.expires_in) || 3600);
  await chooseServer(pending.origin);
  return /^\/app\/[^/]/.test(pending.next) ? pending.next : "/app/home";
}

/** Signs out of `origin`: the session ends there, this tab and the others drop it, and this server forgets it. */
export async function signOutOf(origin: string, sessionHeader = "X-Envoy-Mobile-Session") {
  const token = sessionFor(origin);
  if (token)
    await fetch(origin + "/auth/mobile/logout", {
      method: "POST",
      credentials: "omit",
      headers: { [sessionHeader]: token, Accept: "application/json" },
    }).catch(() => null);
  dropSession(origin);
  setServers(await forgetServer(origin));
}

/** Signs out of every other server, then of this one. */
export async function signOutEverywhere(signOut: () => Promise<void>) {
  for (const origin of otherServers()) await signOutOf(origin);
  await signOut();
}
