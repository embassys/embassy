// The Embassys wordmark (logo A, D216), from the same outlines the web app
// and landing page draw. The eyes are holes cut through the b, so the
// letters take the host's text colour and the logo sits on any background.
// Read aloud as the server's brand; a brand without Embassys' wordmark is
// drawn as its name (D113).
import { brandName, textWordmark } from "../brand.ts";
import { AFTER, B_OFFSET, BEFORE, FLAG, PENNANT, VIEWBOX } from "@embassys/design/brand";
import { B_WITH_EYES } from "@embassys/design/eyes";

export function Wordmark() {
  if (textWordmark()) return <span class="wordmark wordmark-text" title={brandName()}>{brandName()}</span>;
  return <svg class="wordmark" viewBox={VIEWBOX} role="img" aria-label={brandName()}>
    <g fill="currentColor">{BEFORE.map(d => <path key={d} d={d} />)}</g>
    <g transform={`translate(${B_OFFSET} 0)`}>
      <path d={B_WITH_EYES} fill="currentColor" fill-rule="evenodd" />
      <path d={PENNANT} fill={FLAG} />
    </g>
    <g fill="currentColor">{AFTER.map(d => <path key={d} d={d} />)}</g>
  </svg>;
}
