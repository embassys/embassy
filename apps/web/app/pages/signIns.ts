// Your accounts by sign-in. The server keeps one account per sign-in and
// lists each kind of data on it as its own connection (D34), so one Google
// account connected for Calendar, Gmail and Docs is three. The app shows them
// as one sign-in with its services (D156). A device or a built-in account is
// a sign-in of its own.
import { connectorOf } from "../catalog";
import { needsReconnect } from "../App";
import { capability, capital, serviceName } from "../format";
import { isBuiltIn, isLocationDevice, type Connection } from "../types";
import { limited, windowWords } from "./searchWindow";

export interface SignIn {
  /** The provider and the account's label, or the connection's own id. */
  key: string;
  label: string;
  /** Each service on it, in the order the server lists them. */
  services: Connection[];
}

export function bySignIn(connections: Connection[]): SignIn[] {
  const groups = new Map<string, SignIn>();
  for (const c of connections) {
    const alone = isBuiltIn(c.connector_slug) || isLocationDevice(c.connector_slug);
    const key = alone ? c.id : `${connectorOf(c.connector_slug)?.provider ?? c.connector_slug}\n${c.external_account_label}`;
    const group = groups.get(key);
    if (group) group.services.push(c);
    else groups.set(key, { key, label: c.external_account_label, services: [c] });
  }
  return [...groups.values()];
}

/** Disconnected with nothing left to do: neither connected, nor to sign in to again, nor still being cleaned up. */
export const isDisconnected = (c: Connection) => c.status === "revoked" && !c.cleanup_pending;

/**
 * The sign-ins Connectors and Home list (D235): a service you disconnected
 * leaves them, and a sign-in goes once all of it is disconnected, though
 * someone's permission still names it (paused until it connects again).
 * Connecting it again from Add a connector brings it back.
 */
export const listedSignIns = (connections: Connection[]) => bySignIn(connections.filter((c) => !isDisconnected(c)));

/** The service to show first: one that needs signing in again, else one not connected, else the first. */
export const firstOf = (s: SignIn) =>
  s.services.find(needsReconnect) ?? s.services.find((c) => c.status !== "connected") ?? s.services[0]!;

/** "Google" for a Google sign-in; a device's kind ("Location") for a device. */
export function providerName(c: Connection) {
  if (isLocationDevice(c.connector_slug)) return capability(c.connector_slug);
  const known = connectorOf(c.connector_slug);
  // A custom connector is in no catalog: its own title names it.
  if (!known) return c.connector_display_name || capability(c.connector_slug);
  if (known.provider === "envoy") return capability(c.connector_slug);
  return capital(known.provider);
}

/** A sign-in's services in short: "Gmail, Calendar, Docs"; none when they are only the provider itself. */
export const shortServices = (services: Connection[], provider: string) =>
  services
    .map((x) => (connectorOf(x.connector_slug) ? serviceName(x.connector_slug) : x.connector_display_name).replace(new RegExp(`^${provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `, "i"), ""))
    .filter((name) => name.toLowerCase() !== provider.toLowerCase())
    .join(", ");

/**
 * A sign-in's time limits in short (D249), for each service that has one:
 * "Email: last 6 months · Calendar: next 3 months"; empty when none has.
 */
export function limitsLine(services: Connection[]): string {
  return services
    .filter(limited)
    .map((x) => `${capability(x.connector_slug)}: ${windowWords(x.search_window).replace(/^./, (c) => c.toLowerCase())}`)
    .join(" · ");
}

/** A sign-in's provider and its services: "Google · Gmail, Calendar", or "Echo" alone. */
export function providerLine(services: Connection[], provider: string) {
  const short = shortServices(services, provider);
  return short ? `${provider} · ${short}` : provider;
}
