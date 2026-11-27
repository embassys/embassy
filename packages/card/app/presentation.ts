// How to draw the result this card shows, from the service's catalog: its
// capability with its contract's words, its kind and the connectors of the
// accounts it came from. The card's sandbox allows no network, so the server
// sends this slice with each result in `_meta` ("ai.embassys/presentation").
// A result without one (an older server, a replayed saved copy) is drawn as
// before, by its operation.

export type Plural = { one: string; other: string; none?: string };
export type Status = { title: string; detail: string };

export type Words = {
  purpose?: string; asks?: string; theirs?: string; review?: string; name?: string; asks_detail?: string;
  footer?: string; approving?: string; short?: string; short_theirs?: string;
  done?: Plural; done_theirs?: Plural; shared?: Plural; loading?: Status; preparing?: Status;
};

export type PresentedConnector = {
  slug: string; kind: string; provider: string; display_name: string;
  brand?: { mark: string; color: string }; open_label?: string; link?: string; field_labels?: Record<string, string>;
};

export type Presentation = {
  capability: { id: string; kind: string; title: string; effect: "read" | "mutation"; renderer: string; present: Words };
  kind: { id: string; display_name: string; symbol: string; noun: { one: string; other: string }; fields: Record<string, string> } | null;
  connectors: Record<string, PresentedConnector>;
};

/** `_meta` key of the presentation, beside the records and the map. */
export const CARD_PRESENTATION = "ai.embassys/presentation";

let current: Presentation | undefined;

/** Read a result's presentation, keeping the last one when a later envelope has none. */
export function takePresentation(meta: unknown): Presentation | undefined {
  const p = meta as Presentation | undefined;
  if (p && typeof p === "object" && p.capability && typeof p.capability.renderer === "string" && p.connectors) current = p;
  return current;
}

export const presentation = () => current;

/** For tests: start from nothing. */
export function resetPresentation() {
  current = undefined;
}

export const words = (): Words => current?.capability.present ?? {};

/** A plural phrase for a count, `{count}` filled, or undefined. */
export function countWords(phrase: Plural | undefined, n: number): string | undefined {
  if (!phrase) return undefined;
  const text = n === 0 && phrase.none ? phrase.none : n === 1 ? phrase.one : phrase.other;
  return text.replace(/\{count\}/g, String(n));
}

/**
 * The connector an https address belongs to, by the origin of its `link`
 * (docs.google.com for Google Docs), never one with a user or password in it.
 */
export function connectorForUrl(url: unknown): PresentedConnector | undefined {
  if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return undefined;
    return Object.values(current?.connectors ?? {}).find(
      (c) => c.link && c.open_label && new URL(c.link.replace(/\{id\}/g, "x")).origin === parsed.origin,
    );
  } catch {
    return undefined;
  }
}

/** The one connector among the result's accounts that opens its records, if any. */
export const linkingConnector = (): PresentedConnector | undefined =>
  Object.values(current?.connectors ?? {}).find((c) => c.link && c.open_label);

/** The result's connector's name when it came from one kind of account ("Google Docs"). */
export function connectorName(): string | undefined {
  const all = Object.values(current?.connectors ?? {});
  return all.length === 1 ? all[0]?.display_name : undefined;
}

/** A field's label: the connector's own, else its kind's. */
export function fieldLabel(field: string): string | undefined {
  const own = Object.values(current?.connectors ?? {}).map((c) => c.field_labels?.[field]).find(Boolean);
  return own || current?.kind?.fields[field];
}
