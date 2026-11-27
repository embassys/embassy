// Your accounts as Home lists them: the accounts the poll knows, with those
// disconnected for good, and how many people use each.
import { useMemo } from "react";
import { useInbox } from "../App";
import type { Connection } from "../types";
import type { DirectionData } from "./model";

/** How many other people use this account, or any service of a sign-in, now. Your own permissions are not a person. */
export function peopleOn(c: Connection | Connection[], out?: DirectionData) {
  const ids = new Set([c].flat().map((x) => x.id));
  return out ? new Set(out.perms.filter((p) => p.state !== "ended" && !p.self && p.accounts.some((a) => ids.has(a.id))).map((p) => p.person.id)).size : 0;
}

/**
 * Your accounts as the poll lists them, with the accounts disconnected for
 * good that only the permissions' load still has; undefined until the poll
 * has answered once.
 */
export function useAccounts(out?: DirectionData): Connection[] | undefined {
  const inbox = useInbox();
  return useMemo(() => {
    if (!inbox.loaded) return undefined;
    const known = new Set(inbox.connections.map((c) => c.id));
    return [...inbox.connections, ...(out?.connections ?? []).filter((c) => !known.has(c.id))];
  }, [inbox.loaded, inbox.connections, out]);
}
