import type { Person } from "../types.ts";
import { initials, personColor } from "../views/format.ts";

// The pennant flies from the logo's b.
export function Pennant({size = 13}: {size?: number}) {
  return <svg class="pennant" width={Math.round(size * .85)} height={size} viewBox="0 0 11 13" aria-hidden="true">
    <path d="M1.2 12.4V1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    <path class="flag" d="M1.8 1h8.4L7.8 3.7l2.4 2.7H1.8z" />
  </svg>;
}

export type Mood = "look" | "happy" | "down" | "sleep";
// The agent's eyes, in the 40-unit box the arch sits in (34 by 38, as in the
// apps and the logo's b): upright while it waits and blinks, smiling when done,
// lowered when refused, closed when expired.
const EYES: Record<Mood, preact.JSX.Element> = {
  look: <g class="agent-blink"><rect x="13.5" y="17.7" width="4.5" height="7" rx="2.25" /><rect x="22" y="17.7" width="4.5" height="7" rx="2.25" /></g>,
  happy: <path class="agent-line" d="M12.6 22.2q2.6-3.4 5.2 0M22.2 22.2q2.6-3.4 5.2 0" />,
  down: <g><rect x="13.5" y="22" width="4.5" height="6.5" rx="2.25" /><rect x="22" y="22" width="4.5" height="6.5" rx="2.25" /></g>,
  sleep: <path class="agent-line" d="M13 22.5h5.5M21.5 22.5h5.5" />,
};

// The agent: an arch with eyes, the same shape as the logo's b. It tells the request's story.
export function Agent({mood, id}: {mood: Mood; id?: string}) {
  return <svg id={id} class={`agent agent-${mood}`} viewBox="0 0 40 40" aria-hidden="true">
    <path class="agent-body" d="M3 18a17 17 0 0 1 34 0v15a6 6 0 0 1-6 6H9a6 6 0 0 1-6-6Z" />
    {EYES[mood]}
  </svg>;
}

// The approval: a ticket, notched at both ends, as the apps draw a permission.
export function Ticket({children, class: className = ""}: {children?: preact.ComponentChildren; class?: string}) {
  return <span class={`ticket ${className}`}>{children}</span>;
}

export function Avatar({person, name, size = 26}: {person?: Person; name?: string; size?: number}) {
  const label = person?.display_name || person?.handle || name;
  return <span class={`avatar tone-${personColor(person?.handle || label)}`} style={{width: size + 'px', height: size + 'px'}} aria-hidden="true">
    {initials(label)}
  </span>;
}
