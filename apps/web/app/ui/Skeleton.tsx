// Grey shapes where content is on its way: rows shaped like the list that
// will replace them, a card like This week's. The build renders the same
// components into each place's static page, so the first paint and the
// app's own first render match. Widths come from classes (the app's CSP
// allows no style attributes); the shimmer stops with reduced motion.

const LINES: [number, number][] = [
  [62, 38],
  [48, 54],
  [70, 34],
  [56, 46],
];

/** List rows: an avatar or tile, a name and one line under it. */
export function SkRows({ n = 3, tile = false, className = "" }: { n?: number; tile?: boolean; className?: string }) {
  return (
    <div className={"slist sk-list" + (className ? " " + className : "")} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => {
        const [a, b] = LINES[i % LINES.length]!;
        return (
          <div className="srow sk-row" key={i}>
            <span className={"sk sk-av" + (tile ? " tile" : "")} />
            <span className="t">
              <span className={"sk sk-l w" + a} />
              <span className={"sk sk-l sm w" + b} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** A card with a figure, a line and seven day bars, like This week. */
export function SkWeek() {
  return (
    <div className="card week-card sk-week" aria-hidden="true">
      <span className="sk sk-fig" />
      <span className="sk sk-l sm w56" />
      <span className="sk-bars">
        {Array.from({ length: 7 }, (_, i) => (
          <span className="sk" key={i} />
        ))}
      </span>
    </div>
  );
}

/** A page's content on its way: a few rows, announced once to screen readers. */
export function SkPage({ n = 4 }: { n?: number }) {
  return (
    <div className="sk-page" role="status">
      <span className="sr-only">Loading…</span>
      <SkRows n={n} />
    </div>
  );
}
