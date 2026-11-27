// When none of the owner's accounts can approve a request: why, and what fixes it.
import { capability } from "../../format";
import { Link, paths } from "../../router";
import { type Connection, type Setup } from "../../types";
import { ConnectButton, connectorAccount } from "../RequestCard";
import type { Sheet } from "./sheet";

/** Why nothing can approve yet, and what fixes it, said once in the card. */
export function MissingAccount({ s }: { s: Sheet }) {
  const { r, accounts, inApp, missing, unavailable, setup } = s;
  if (accounts.length || inApp) return null;
  return (
    // The decision below keeps its deadline, and Approve points here for its reason.
    <div className="req-warn" id={`blocker-${r.id}`} data-missing-account={missing?.state ?? "profile"}>
      <p>
        {unavailable}
        {missing?.state === "paused" ? "" : " This request will wait here."}
      </p>
      {missing?.state === "unset" && setup.admin ? (
        <Link className="b sm primary" to="/app/admin/services">
          {missing.action}
        </Link>
      ) : (
        missing?.action && connectorAccount(r.connector_slug, setup) && <ConnectButton slug={r.connector_slug} label={missing.action} returnTo={paths.request(r.id)} />
      )}
    </div>
  );
}

/**
 * Why no account can approve this request, and the fix: none of the connector
 * ("Connect a Gmail account", even when the owner has another provider of the
 * same kind), one to sign in again (signed out, lapsed, or bound to a backend
 * approvals refuse), or all turned off by the server's admin, which the owner waits out.
 * A service the server has not set up yet needs the admin first: an admin
 * gets the way to set it up, anyone else whom to ask.
 */
export function missingAccount(slug: string, ofConnector: Connection[], setup: Setup): { state: "connect" | "reconnect" | "paused" | "unset"; reason: string; action: string } {
  const name =
    setup.connectors.find((c) => c.slug === slug)?.display_name ??
    setup.catalog.find((c) => c.slug === slug)?.display_name ??
    ofConnector[0]?.connector_display_name ??
    capability(slug);
  const paused = (c: Connection) => !!c.integration_disabled || c.status === "disabled";
  const fixable = ofConnector.filter((c) => !paused(c));
  if (fixable.length)
    return {
      state: "reconnect",
      reason: fixable.length === 1 ? `Reconnect ${fixable[0]!.external_account_label} to approve.` : `Reconnect your ${name} accounts to approve.`,
      action: "Reconnect",
    };
  if (ofConnector.length) return { state: "paused", reason: `This server’s admin has turned ${name} off. This request will wait here until they turn it on again.`, action: "" };
  if (!setup.connectors.some((c) => c.slug === slug))
    return setup.admin
      ? { state: "unset", reason: `Set up ${name} on this server, then connect an account to approve.`, action: `Set up ${name}` }
      : { state: "unset", reason: `Ask your admin to set up ${name}. Then you can connect an account and approve.`, action: "" };
  return { state: "connect", reason: `Connect ${/^[aeiou]/i.test(name) ? "an" : "a"} ${name} account to approve.`, action: `Connect ${name}` };
}
