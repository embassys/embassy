// The brand's wordmark (D89, D113): Embassys' own, drawn from the approved
// outlines (logo A, D216) for `EMBASSYS_WORDMARK`, whose eyes are holes cut through the
// b so the logo sits on any background; another brand's image; or,
// without one, the brand's name in the brand type.
import { EMBASSYS_WORDMARK } from "@embassys/design/wordmark";
import { useBrand } from "../brand";
import { AFTER, B_OFFSET, BEFORE, FLAG, MARK_VIEWBOX, PENNANT, VIEWBOX } from "./brand";
import { B_WITH_EYES } from "./eyes";

function TheB() {
  return (
    <>
      <path d={B_WITH_EYES} fill="currentColor" fillRule="evenodd" />
      <path d={PENNANT} fill={FLAG} />
    </>
  );
}

export function Wordmark({ className = "" }: { className?: string }) {
  const brand = useBrand();
  if (!brand.wordmark) return <span className={"wmark " + className}>{brand.name}</span>;
  if (brand.wordmark !== EMBASSYS_WORDMARK)
    return (
      <span className={"wmark " + className}>
        <img className="wm-svg" src={brand.wordmark} alt={brand.name} />
      </span>
    );
  return <EmbassysWordmark className={className} label={brand.name} />;
}

/**
 * Embassys' own wordmark whatever the brand, such as "Runs on embassys" under
 * a self-hosted server's sign-in card (D194).
 */
export function EmbassysWordmark({ className = "", label = "Embassys" }: { className?: string; label?: string }) {
  return (
    <span className={"wmark " + className}>
      <svg className="wm-svg" viewBox={VIEWBOX} role="img" aria-label={label}>
        <g fill="currentColor">
          {BEFORE.map((d) => (
            <path key={d} d={d} />
          ))}
        </g>
        <g transform={`translate(${B_OFFSET} 0)`}>
          <TheB />
        </g>
        <g fill="currentColor">
          {AFTER.map((d) => (
            <path key={d} d={d} />
          ))}
        </g>
      </svg>
    </span>
  );
}

/** The b on its own, for small places. */
export function Mark({ className = "" }: { className?: string }) {
  const brand = useBrand();
  return (
    <svg className={"mark " + className} viewBox={MARK_VIEWBOX} role="img" aria-label={brand.name}>
      <TheB />
    </svg>
  );
}
