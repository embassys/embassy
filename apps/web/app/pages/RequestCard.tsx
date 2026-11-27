// Helpers shared by the request and review pages: a decided card's leaving
// moment, and connecting an account a request needs.
import { useState } from "react";
import { api } from "../api";
import { useReady, useSession } from "../session";
import { FormError, useSubmit } from "../ui/bits";

type Leaving = null | { ok: boolean; until?: string };

export function useLeaving() {
  const { changed } = useSession();
  const [leaving, setLeaving] = useState<Leaving>(null);
  const leave = (ok: boolean, until?: string) => {
    setLeaving({ ok, until });
    // Let the agent react and the card lift or slip away before the queue refreshes.
    window.setTimeout(changed, window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 50 : 1400);
  };
  return { leaving, leave };
}

export function connectorAccount(slug: string, setup: ReturnType<typeof useReady>["setup"]) {
  return setup.connectors.find((c) => c.slug === slug);
}

/** Where a connection started from a page returns once it completes; read by the connection callback route (`start/routes/connections.callback.tsx`). */
export const CONNECT_RETURN = "envoy.connect.return";

/**
 * The services an account's Reconnect still has to connect after the one it
 * started, in order: a provider connects one service at a time, so the
 * connection callback starts the next until none is left.
 */
export const CONNECT_NEXT = "envoy.connect.next";

type Ready = ReturnType<typeof useReady>["setup"];

/**
 * Sends the browser to the provider to connect `slug`, remembering where to
 * return and which services to connect after it.
 */
export async function startConnect(setup: Ready, slug: string, returnTo?: string, next: string[] = []) {
  const option = setup.connectors.find((c) => c.slug === slug);
  if (!option) throw Error("This service is not available to connect.");
  const result = await api<{ authorization_url: string }>("/v1/connections/start", "POST", {
    connector_slug: slug,
    backend: option.backend,
    redirect_uri: setup.callback_url,
  });
  const url = new URL(result.authorization_url);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw Error("The service returned an invalid connection link.");
  try {
    if (returnTo) sessionStorage.setItem(CONNECT_RETURN, returnTo);
    else sessionStorage.removeItem(CONNECT_RETURN);
    if (next.length) sessionStorage.setItem(CONNECT_NEXT, JSON.stringify(next));
    else sessionStorage.removeItem(CONNECT_NEXT);
  } catch {
    // Without storage the connection still completes, on the Accounts page;
    // the services after it are reconnected one by one from there.
  }
  location.assign(url.href);
}

/** Connects `slug`, then each of `then` in turn (an account's Reconnect). */
export function ConnectButton({ slug, then = [], label = "Connect account", className = "b sm primary", returnTo }: { slug: string; then?: string[]; label?: string; className?: string; returnTo?: string }) {
  const { setup } = useReady();
  const submit = useSubmit();
  const go = () => void submit.run(() => startConnect(setup, slug, returnTo, then));
  return (
    <>
      <button type="button" className={className} onClick={go} disabled={submit.busy}>
        {label}
      </button>
      {submit.error && <FormError error={submit.error} />}
    </>
  );
}
