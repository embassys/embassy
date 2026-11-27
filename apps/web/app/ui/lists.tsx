// Long lists stay calm: a list shows its first rows, then "Show 50 more", and
// a filter field appears once a list is long enough to need one.
import { useEffect, useState } from "react";
import { num } from "../format";
import { Icon } from "./icons";

/** A list longer than this offers a filter field. */
export const FILTER_FROM = 20;
/** Rows added by each "Show more". */
export const STEP = 50;

/** `value`, once it has stopped changing for `ms`: typing in a search box doesn't regroup on every key. */
export function useDebounced<T>(value: T, ms = 150): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** How many rows of a list to show: `first`, then `STEP` more each time. */
export function useShown(first: number) {
  const [shown, setShown] = useState(first);
  return { shown, more: () => setShown((n) => n + STEP), fewer: () => setShown(first) };
}

/** "Show 12 more", or "Show 50 more of 1,234" when more are hidden than one step shows. */
export const moreLabel = (hidden: number, step = STEP) =>
  hidden <= step ? `Show ${num(hidden)} more` : `Show ${num(step)} more of ${num(hidden)}`;

/**
 * The control under a capped list: "Show N more" while rows are hidden, then
 * "Show fewer" once more than the first rows are shown.
 */
export function ShowMore({
  total,
  shown,
  first,
  onMore,
  onFewer,
}: {
  total: number;
  shown: number;
  first: number;
  onMore: () => void;
  onFewer: () => void;
}) {
  const hidden = total - Math.min(shown, total);
  if (hidden > 0)
    return (
      <button type="button" className="grp-more" onClick={onMore}>
        {moreLabel(hidden)}
      </button>
    );
  if (total > first)
    return (
      <button type="button" className="grp-more" onClick={onFewer}>
        Show fewer
      </button>
    );
  return null;
}

/** A filter field for a long list. */
export function ListFilter({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="search ysearch">
      <Icon name="search" />
      <span className="sr-only">{label}</span>
      <input type="search" placeholder={label} autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** Whether any of the texts contains the lower-cased needle. */
export const matchesAny = (needle: string, ...texts: (string | null | undefined)[]) =>
  !needle || texts.some((s) => s?.toLowerCase().includes(needle));
