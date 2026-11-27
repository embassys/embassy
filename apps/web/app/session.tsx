// Who is signed in, the app's configuration, and a shared refresh signal.
import { setServedBrand, setServerName } from "./brand";
import { setCatalog } from "./catalog";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, APIError, setGuest, whenUnauthorized } from "./api";
import type { Me, Setup } from "./types";
import { activeServer, signInPath, signOutOf } from "./servers";
import { clearBrowserStorage } from "./browser-storage";
import { recordBrowserError, RequestError, type RequestDetails } from "./diagnostics";

export type State =
  | { status: "loading"; label?: string }
  | { status: "signed-out"; message: string }
  | { status: "failed"; message: string; details?: RequestDetails }
  | { status: "ready"; me: Me; setup: Setup };

interface Session {
  state: State;
  reload: () => Promise<void>;
  signedOut: (message?: string) => void;
  /** End the session and follow the provider's logout; nothing else renders meanwhile. */
  signOut: () => Promise<void>;
  /** Bumped after any change, so every loaded view fetches again. */
  version: number;
  changed: () => void;
}

const SessionContext = createContext<Session | null>(null);

/**
 * What the page knows before React starts: the session, the person and the
 * configuration the server embedded in the page, so the app opens without
 * round trips. Read once and removed. Absent or invalid, the app fetches
 * them instead.
 */
export function readBootstrap(): { me: Me; setup: Setup } | null {
  const node = document.getElementById("bootstrap");
  if (!node) return null;
  node.remove();
  try {
    const data = JSON.parse(node.textContent || "");
    if (!data.me?.id || !Array.isArray(data.setup?.connectors)) return null;
    return { me: data.me, setup: data.setup };
  } catch {
    return null;
  }
}

/** The session, person and configuration from the API, as a starting state. */
export async function loadSession(): Promise<State> {
  try {
    // Embassy (D40): no token to fetch first; the server checks each change's Origin.
    const [me, setup] = await Promise.all([
      api<Me>("/v1/me", "GET", undefined, { quiet: true }),
      api<Setup>("/app/api/setup", "GET", undefined, { quiet: true }),
    ]);
    // The server's brand (D89), or its name (D113), for the page's title
    // before anything renders; this server's, with another in use (D152).
    if (!activeServer()) {
      setServerName(setup.server_name);
      setServedBrand(setup.brand);
    }
    return { status: "ready", me, setup };
  } catch (e) {
    recordBrowserError(e);
    if (e instanceof APIError && e.status === 401) return { status: "signed-out", message: "" };
    return { status: "failed", message: (e as Error).message,
      details: e instanceof APIError || e instanceof RequestError ? e.details : undefined };
  }
}

/**
 * Start a guest session from an invite email's link (`/app/guest#egl_…`):
 * the token is exchanged for the usual session cookie, marked guest, which
 * reaches only answering requests and the accounts to answer them with.
 * An expired link, or one whose account has since been
 * created, says so; `null` means there is nothing to show but that.
 */
export async function startGuest(token: string): Promise<State | null> {
  try {
    await api<{ email: string }>("/v1/guest/session", "POST", { token }, { quiet: true, expected: [422] });
    const [me, setup] = await Promise.all([api<Me>("/v1/me"), api<Setup>("/app/api/setup")]);
    return { status: "ready", me, setup };
  } catch (e) {
    if (e instanceof APIError && e.status === 422) return null;
    recordBrowserError(e);
    return { status: "failed", message: (e as Error).message,
      details: e instanceof APIError || e instanceof RequestError ? e.details : undefined };
  }
}

/**
 * The app mounts with its session already known (embedded in the page, or
 * fetched while the server-rendered skeleton stays on screen), so it never
 * shows a loading screen of its own at start.
 */
export function SessionProvider({ initial, children }: { initial: State; children: ReactNode }) {
  const [state, setState] = useState<State>(initial);
  const [version, setVersion] = useState(0);
  // Embassy (D40): the loaded views live in the app's query cache.
  const queries = useQueryClient();
  const loaded = { predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== "session" };
  // Before any page renders and loads: a guest's loaders leave out what needs an account.
  // Optional: an unexpected /v1/me shape must fail inside the page's error
  // boundary, which can report it, not here above it.
  setGuest(state.status === "ready" && !!state.me?.guest);
  // Before any page renders: the kinds, capabilities and connectors it draws with.
  if (state.status === "ready") setCatalog(state.setup.definitions);
  const generation = useRef(0);
  const leaving = useRef(false);
  const signedOut = useCallback((message = "") => {
    if (leaving.current) return;
    // This server's session ended (D228): what this browser kept goes too.
    // Another server's sign-in again needs the other sessions this tab holds.
    if (!activeServer()) clearBrowserStorage({ leaving: false });
    generation.current++;
    queries.removeQueries(loaded);
    setState({ status: "signed-out", message });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const signOut = useCallback(async () => {
    // Another server (D152): signed out there, and this server's app again.
    const other = activeServer();
    if (other) {
      leaving.current = true;
      setState({ status: "loading", label: "Signing you out…" });
      await signOutOf(other);
      // Nothing the app kept stays in this browser (D228).
      clearBrowserStorage();
      location.assign("/app/home");
      return;
    }
    const result = await api<{ logout_url: string }>("/auth/logout", "POST", {});
    // Stay on "Signing you out" until the provider's logout brings the browser
    // back; a sign-in screen now would race that redirect.
    leaving.current = true;
    generation.current++;
    setState({ status: "loading", label: "Signing you out…" });
    // Nothing the app kept stays in this browser (D228).
    clearBrowserStorage();
    location.assign(result.logout_url);
  }, []);
  const reload = useCallback(async () => {
    const seq = ++generation.current;
    const next = await loadSession();
    if (seq === generation.current) setState(next);
  }, []);
  useEffect(() => {
    whenUnauthorized((message) => signedOut(message));
    // A share link's page opens before the session is known.
    if (initial.status === "loading") void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedOut]);
  // A start that failed for lack of a connection tries again by itself when
  // the device is back online or the page is shown again.
  useEffect(() => {
    if (state.status !== "failed") return;
    const retry = () => document.visibilityState === "visible" && void reload();
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [state.status, reload]);
  // Signed out on another server in use: its own sign-in again, which is one
  // "Continue" while the browser is still signed in there (D152).
  useEffect(() => {
    const other = activeServer();
    if (state.status === "signed-out" && other) location.assign(signInPath(other, location.pathname + location.search));
  }, [state.status]);
  const changed = useCallback(() => {
    void queries.invalidateQueries(loaded);
    setVersion((v) => v + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <SessionContext.Provider value={{ state, reload, signedOut, signOut, version, changed }}>{children}</SessionContext.Provider>
  );
}

export function useSession() {
  const s = useContext(SessionContext);
  if (!s) throw new Error("SessionProvider missing");
  return s;
}

/** Whether this is a guest answering through an invite's link, without an account. */
export function useGuest() {
  const { state } = useSession();
  return state.status === "ready" && !!state.me?.guest;
}

/** The signed-in person and configuration; only used under a ready session. */
export function useReady() {
  const { state } = useSession();
  if (state.status !== "ready") throw new Error("Session not ready");
  return state;
}

// The pages read through these; they live with the app's data layer.
export { useLoad, type Loaded } from "./data";
