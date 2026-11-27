// Small charts: a week of daily bars and a single horizontal meter. Sizes go
// through the CSSOM because the app's CSP allows no style attributes.

const height = (h: number) => (el: HTMLElement | null) => {
  if (el) el.style.height = Math.round(h * 100) + "%";
};
const width = (w: number) => (el: HTMLElement | null) => {
  if (el) el.style.width = Math.round(w * 100) + "%";
};

/** Seven (or any number of) daily bars; the last is today and drawn darker. */
export function WeekBars({ values, label, days }: { values: number[]; label: string; days?: string[] }) {
  const max = Math.max(1, ...values);
  return (
    <span className={"wbars" + (days ? " labelled" : "")} role="img" aria-label={label}>
      {values.map((v, i) => (
        <span className="wbar" key={i}>
          <span className="wcol">
            <i className={v ? undefined : "none"} ref={height(v ? Math.max(0.2, v / max) : 0.04)} />
          </span>
          {days && <small aria-hidden="true">{days[i]}</small>}
        </span>
      ))}
    </span>
  );
}

/** A quiet horizontal meter, as a share of the largest value shown beside it. */
export function Meter({ value }: { value: number }) {
  return (
    <span className="meter" aria-hidden="true">
      <i ref={width(Math.max(0, Math.min(1, value)))} />
    </span>
  );
}
