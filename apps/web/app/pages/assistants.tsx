// Your assistants on the permissions you hold. Since 2026-10-13 a permission
// belongs to the person who holds it, never to the one assistant that asked:
// any of your assistants may use it. On each one, each assistant is Allowed
// (the default; on your own permissions, on all the accounts it covers or on
// some), Ask me (every use waits until you see what it would get and confirm
// it) or Blocked (refused; the owner is not told and not asked again). Only
// the exceptions are listed by the service, per assistant, at
// `/v1/credentials/{id}/limits` (docs/grants.md).
import type { AgentAccessOut } from "@embassys/contracts";
import type { ReactNode } from "react";
import { cached } from "../../start/context";
import { api } from "../api";
import { firstName, kindName, kindOf, possessive } from "../format";
import { assistantName, plainName } from "../plain";
import { hasAccountAccess, type AgentAccessState, type AssistantLimit, type Credential } from "../types";
import { colorFor } from "../ui/bits";
import { Agent } from "../ui/icons";

/**
 * Connected assistants, not revoked or expired, each agent once: rows with
 * the same `agent_id` are registrations of one agent (Embassy D239), of which
 * the first listed stays.
 */
export const liveAssistants = (credentials: Credential[]) => {
  const seen = new Set<string>();
  return credentials.filter((c) => {
    if (c.revoked_at || (c.expires_at && new Date(c.expires_at) < new Date())) return false;
    if (!c.agent_id) return true;
    if (seen.has(c.agent_id)) return false;
    seen.add(c.agent_id);
    return true;
  });
};

/** The three choices, in the order they are offered. */
export const CHOICES: { state: AgentAccessState; title: string }[] = [
  { state: "allowed", title: "Allowed" },
  { state: "ask", title: "Ask me" },
  { state: "blocked", title: "Blocked" },
];

/** One assistant limited on one permission. */
export interface Limited {
  /** The assistant's credential id, which also picks its colour. */
  id: string;
  name: string;
  /** `off`: allowed on some of your accounts, not the one in question. */
  state: "ask" | "blocked" | "off";
}

export interface Limits {
  /** Your live assistants that signed in: the ones a permission can limit. */
  assistants: Credential[];
  /** Each permission's limited assistants, Blocked first. */
  byGrant: Map<string, Limited[]>;
  /**
   * Each assistant's settings on your own data per account and on what each
   * person shares per kind of data (D187), by credential; missing on a
   * server from before them.
   */
  access: Map<string, AgentAccessOut>;
}

/** An agent's settings as the server answered them, or null from a server without them. */
export const dataAccess = (value: unknown): AgentAccessOut | null =>
  value && typeof value === "object" && Array.isArray((value as AgentAccessOut).own) && Array.isArray((value as AgentAccessOut).shared)
    ? (value as AgentAccessOut)
    : null;

/** Where one agent is Blocked or asks you first (D187), each by the row's label on its page. */
export function accessLimits(access: AgentAccessOut): { blocked: string[]; ask: string[] } {
  const rows = [...access.own, ...access.shared];
  return {
    blocked: rows.filter((r) => r.state === "blocked").map((r) => r.label),
    ask: rows.filter((r) => r.state === "ask").map((r) => r.label),
  };
}

// Embassy (D40): kept in the app's query cache, like the permission lists.
export const limitsLoad = () => ({ queryKey: ["limits"], queryFn: () => loadLimits() });

/**
 * Every limit on every permission you hold, one small read per assistant.
 * Refreshed by the session's change like the permission lists, so a change
 * made anywhere shows at once.
 */
export function cachedLimits(_version: number): Promise<Limits> {
  return cached(limitsLoad());
}

async function loadLimits(): Promise<Limits> {
  const credentials = await api<Credential[]>("/v1/credentials", "GET", undefined, { quiet: true });
  const assistants = liveAssistants(credentials).filter(hasAccountAccess);
  // An older server has no limits to read; nothing is then limited.
  const [lists, settings] = await Promise.all([
    Promise.all(
      assistants.map((c) =>
        api<AssistantLimit[]>(`/v1/credentials/${encodeURIComponent(c.id)}/limits`, "GET", undefined, { quiet: true, expected: [404, 405] }).catch(
          () => [] as AssistantLimit[],
        ),
      ),
    ),
    // A server from before D187 has no such route.
    Promise.all(
      assistants.map((c) =>
        api<AgentAccessOut>(`/v1/credentials/${encodeURIComponent(c.id)}/data-access`, "GET", undefined, { quiet: true, expected: [404, 405] })
          .then(dataAccess)
          .catch(() => null),
      ),
    ),
  ]);
  const access = new Map<string, AgentAccessOut>();
  assistants.forEach((c, i) => {
    const found = settings[i];
    if (found) access.set(c.id, found);
  });
  const byGrant = new Map<string, Limited[]>();
  assistants.forEach((c, i) => {
    for (const l of lists[i] ?? []) {
      // Allowed on some of your own accounts: an account's page shows that, not a person's row.
      if (l.state === "allowed") continue;
      const list = byGrant.get(l.grant_id) ?? [];
      list.push({ id: c.id, name: assistantName(c), state: l.state });
      byGrant.set(l.grant_id, list);
    }
  });
  for (const list of byGrant.values()) list.sort((a, b) => Number(b.state === "blocked") - Number(a.state === "blocked") || a.name.localeCompare(b.name));
  return { assistants, byGrant, access };
}

const rank = { blocked: 2, off: 1, ask: 0 } as const;

/**
 * Your assistants limited on one permission, as it lists them
 * (`assistants`): Blocked, Ask me, and, on one of your accounts, those
 * allowed only on others of your accounts (`off`).
 */
export const limitedOf = (
  assistants: { credential_id: string; name: string; client_id?: string | null; state: string; connection_ids?: string[] | null }[] | null | undefined,
  account?: string,
): Limited[] =>
  (assistants ?? [])
    .map((a): Limited | null => {
      const state = a.state === "blocked" || a.state === "ask" ? a.state : account && a.connection_ids && !a.connection_ids.includes(account) ? "off" : null;
      return state ? { id: a.credential_id, name: assistantName(a), state } : null;
    })
    .filter((x): x is Limited => !!x)
    .sort((a, b) => rank[b.state] - rank[a.state] || a.name.localeCompare(b.name));

/** The limits on any of these permissions, each assistant once, Blocked first. */
export function limitsOn(limits: Limits | undefined, grantIds: string[]): Limited[] {
  if (!limits) return [];
  const seen = new Map<string, Limited>();
  for (const id of grantIds)
    for (const l of limits.byGrant.get(id) ?? []) {
      const had = seen.get(l.id);
      if (!had || (had.state === "ask" && l.state === "blocked")) seen.set(l.id, l);
    }
  return [...seen.values()].sort((a, b) => Number(b.state === "blocked") - Number(a.state === "blocked") || a.name.localeCompare(b.name));
}

/** "ChatGPT asks you first", "ChatGPT blocked", "ChatGPT can’t use this account". */
export const limitWords = (l: Limited) =>
  l.state === "blocked" ? `${l.name} blocked` : l.state === "off" ? `${l.name} can’t use this account` : `${l.name} asks you first`;

/**
 * A quiet marker on a row: the assistant's mark and what limits it. One
 * marker; more than one assistant limited adds "and N more", in the tooltip
 * by name.
 */
export function LimitMarker({ limits }: { limits: Limited[] }) {
  if (!limits.length) return null;
  const [first, ...rest] = limits as [Limited, ...Limited[]];
  const all = limits.map(limitWords).join(", ");
  return (
    <span className="lim-mark" title={all} data-limit={first.state}>
      <Agent color={colorFor(first.id)} />
      <span className="lm-t">{limitWords(first)}</span>
      {rest.length > 0 && <span className="lm-more"> and {rest.length} more</span>}
      <span className="sr-only">{rest.length ? ": " + all : ""}</span>
    </span>
  );
}

/**
 * One assistant or account with Allowed / Ask me / Blocked beside it and one
 * plain line explaining the current choice: the Assistant page's accounts and
 * a permission's assistants share it.
 */
export function ChoiceRow({
  lead,
  title,
  sub,
  state,
  why,
  label,
  busy,
  disabled,
  onChoose,
  data,
  extra,
}: {
  lead: ReactNode;
  title: string;
  sub: ReactNode;
  state: string;
  why: string;
  label: string;
  busy: boolean;
  disabled: boolean;
  onChoose: (state: AgentAccessState) => void;
  data: Record<string, string>;
  /** More under the explanation, such as which of your accounts. */
  extra?: ReactNode;
}) {
  const known = CHOICES.some((c) => c.state === state);
  return (
    <li className="aa-row" data-state={state} aria-busy={busy || undefined} {...data}>
      {lead}
      <span className="aa-t">
        <b title={title}>{title}</b>
        <small>
          {sub}
          {/* On a wide page the choice's line follows when it was used, on the same line. */}
          {known && why && <span className="aa-why-in" aria-hidden="true"> · {why}</span>}
        </small>
      </span>
      {known ? (
        <div className="seg view-seg small aa-seg" role="group" aria-label={label}>
          {CHOICES.map((s) => (
            <button key={s.state} type="button" aria-pressed={state === s.state} disabled={disabled} onClick={() => state !== s.state && onChoose(s.state)}>
              {s.title}
            </button>
          ))}
        </div>
      ) : (
        // A setting this build does not know: shown as the service says it, never as another choice.
        <span className="aa-other">{state.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase())}</span>
      )}
      {known && why && <p className="aa-why">{why}</p>}
      {known && extra}
    </li>
  );
}

/** "calendar", "email", "documents": what a permission reads, after a name ("Riley Chen’s calendar"). */
export const thingOf = (connector: string | null | undefined) => kindName[kindOf(connector)].toLowerCase();

/**
 * What a request is for, as its title says it: the kind's name, or, for a
 * custom connector's (D208), whose kinds the app has no names for, that
 * connector's data ("Keyed data").
 */
export const requestThing = (r: { connector_slug: string; connector_display_name: string }) =>
  r.connector_slug.startsWith("@") && r.connector_display_name ? `${r.connector_display_name} data` : thingOf(r.connector_slug);

/**
 * The assistant a review names: its credential (for its colour) and its name
 * as the app shows it, from the stored name and client id ("claude.ai" for
 * an assistant stored as "Connected agent").
 */
export function reviewAssistant(r: { assistant?: string | null; assistant_credential_id?: string | null; assistant_client_id?: string | null }) {
  return {
    id: r.assistant_credential_id ?? undefined,
    name: r.assistant || r.assistant_client_id ? assistantName({ name: r.assistant ?? "", client_id: r.assistant_client_id }) : "Your agent",
  };
}

/**
 * A permission's plain name from its holder's side: "When Riley is busy",
 * "Riley’s calendar". `owner` is null for your own data, which keeps "Your
 * calendar" and "When you’re busy".
 */
export function heldName(ref: string, fallback: string, owner: string | null) {
  const name = plainName(ref, fallback);
  if (!owner) return name;
  const first = firstName(owner);
  return name
    .replace(/^When you’re busy$/, `When ${first} is busy`)
    .replace(/^Where you are$/, `Where ${first} is`)
    .replace(/^Your /, possessive(first) + " ");
}
