// Line icons from the design system, drawn on a 24px grid. The brand icons
// (pavilion, visa, passport, agents, boat, bridge…) come from brandIcons.ts and
// take precedence over a generic icon of the same name.
import type { ReactNode } from "react";
import { BRAND_ICONS } from "./brandIcons";

const paths: Record<string, ReactNode> = {
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="15" rx="3" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="2.5" />
      <path d="M4 7l8 6 8-6" />
    </>
  ),
  file: <path d="M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-14a1.5 1.5 0 0 1-1.5-1.5z" />,
  shield: <path d="M12 3.5 19 6v5.5c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6z" />,
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="10" rx="2.5" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </>
  ),
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  cross: <path d="M7 7l10 10M17 7 7 17" />,
  at: (
    <>
      <circle cx="12" cy="12" r="3.6" />
      <path d="M15.6 8.5v4.6a2.7 2.7 0 0 0 5.4 0V12a9 9 0 1 0-3.6 7.2" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5s1.3-6.1 3.9-8.5z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  alert: (
    <>
      <path d="M12 4.5l8.5 15h-17z" />
      <path d="M12 10v4.2M12 16.8v.2" />
    </>
  ),
  // People as squircles, as the people they stand for (style D).
  users: (
    <>
      <rect x="4.5" y="4" width="7.5" height="7.5" rx="2.8" />
      <path d="M3 20.5c.4-3.6 2.7-5.6 5.25-5.6s4.85 2 5.25 5.6z" />
      <rect x="14.5" y="6.5" width="5.5" height="5.5" rx="2.1" />
      <path d="M16.2 15c2.4-.1 4.4 1.7 4.8 5.5" />
    </>
  ),
  pulse: <path d="M3 12h4l2.5-6 5 12 2.5-6H21" />,
  // A week of use as arch bars: Activity's place.
  activity: <path d="M5 20v-5a1.5 1.5 0 0 1 3 0v5M10.5 20V9a1.5 1.5 0 0 1 3 0v11M16 20v-8a1.5 1.5 0 0 1 3 0v8M3.5 20h17" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  link: (
    <>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </>
  ),
  external: <path d="M13.5 4.5h6v6M19.5 4.5l-8 8M17.5 13.5v4.5a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V8A1.5 1.5 0 0 1 6 6.5h4.5" />,
  back: <path d="M14.5 5.5 8 12l6.5 6.5" />,
  chevron: <path d="M9.5 5.5 16 12l-6.5 6.5" />,
  inbox: (
    <>
      <path d="M4 13.5h4.2l1.4 2.5h4.8l1.4-2.5H20" />
      <path d="M6 5.5h12l2 8V19H4v-5.5z" />
    </>
  ),
  flag: (
    <>
      <path d="M6.5 21V3.5" />
      <path d="M6.5 4.5h11l-3 3.75 3 3.75h-11" />
    </>
  ),
  arrowin: (
    <>
      <path d="M12 4.5V15" />
      <path d="M7.5 10.5 12 15l4.5-4.5" />
      <path d="M5 19.5h14" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3.5v4.5M15 3.5v4.5" />
      <path d="M6.5 8h11v3a5.5 5.5 0 0 1-11 0z" />
      <path d="M12 16.5v4" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="3.6" />
      <path d="M10.6 12.4 19 4M15.5 7.5l2.2 2.2M17.6 5.4l1.8 1.8" />
    </>
  ),
  dots: (
    <>
      <circle cx="6" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="18" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6" />
    </>
  ),
  signout: (
    <>
      <path d="M14 4.5h3.5A1.5 1.5 0 0 1 19 6v12a1.5 1.5 0 0 1-1.5 1.5H14" />
      <path d="M10 8l-4 4 4 4M6 12h9" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
      <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
    </>
  ),
  // Parts of a resource, for the scope strip in rows.
  person: (
    <>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20c1.2-3.6 4-5.5 7-5.5s5.8 1.9 7 5.5" />
    </>
  ),
  to: <path d="M4 12h14M13 6l6 6-6 6" />,
  /** You share with them (People's Sees line). */
  upright: <path d="M7 17 17 7M9 7h8v8" />,
  /** They share with you (People's Shares line). */
  downleft: <path d="M17 7 7 17M15 17H7V9" />,
  cc: (
    <>
      <circle cx="9" cy="9" r="3" />
      <circle cx="16.5" cy="10" r="2.5" />
      <path d="M3.5 19c.9-3 3-4.5 5.5-4.5s4.6 1.5 5.5 4.5M15 14.6c2.3.2 4 1.6 5 4.4" />
    </>
  ),
  subject: <path d="M5 7h14M5 12h9" />,
  snippet: <path d="M5 8h14M5 12h14M5 16h6" />,
  body: <path d="M5 6h14M5 10h14M5 14h14M5 18h9" />,
  clip: <path d="m20 11.5-7.6 7.6a4.6 4.6 0 0 1-6.5-6.5l7.9-7.9a3 3 0 0 1 4.3 4.3l-7.7 7.7a1.5 1.5 0 0 1-2.1-2.1l7.1-7.1" />,
  pin: (
    <>
      <path d="M12 21s6.5-5.6 6.5-11a6.5 6.5 0 0 0-13 0C5.5 15.4 12 21 12 21z" />
      <circle cx="12" cy="10" r="2.3" />
    </>
  ),
  title: <path d="M6 6h12M12 6v13" />,
  notes: <path d="M6 4h12v16H6zM9 9h6M9 13h6" />,
  chart: <path d="M6 19v-5M12 19V6M18 19v-9" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 7.6v.1" />
    </>
  ),
  status: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.5 12.2 2.4 2.3 4.6-4.8" />
    </>
  ),
  created: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 8v8M8 12h8" />
    </>
  ),
  send: (
    <>
      <path d="M20.5 3.5 3.5 10.6l7 2.9 2.9 7z" />
      <path d="m10.5 13.5 10-10" />
    </>
  ),
  dot: <circle cx="12" cy="12" r="2.5" />,
  home: (
    <>
      <path d="M4 11 12 4.5 20 11v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
      <path d="M10 20v-3.4a2 2 0 0 1 4 0V20" />
    </>
  ),
  pen: <path d="M15.5 4.5l4 4L9 19H5v-4z" />,
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  bot: (
    <>
      <rect x="4" y="7" width="16" height="13" rx="4" />
      <path d="M12 3v4M9 12v2m6-2v2" />
    </>
  ),
};

/**
 * The light fill under an icon's outline (style D: one colour, the outline
 * over a fill of itself at about a fifth), for the icons with a closed shape.
 */
const duo: Record<string, ReactNode> = {
  calendar: <rect x="3.5" y="5" width="17" height="15" rx="3" />,
  mail: <rect x="3" y="5.5" width="18" height="13" rx="2.5" />,
  file: <path d="M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-14a1.5 1.5 0 0 1-1.5-1.5z" />,
  shield: <path d="M12 3.5 19 6v5.5c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6z" />,
  lock: <rect x="5" y="10.5" width="14" height="10" rx="2.5" />,
  clock: <circle cx="12" cy="12" r="8.5" />,
  users: (
    <>
      <rect x="4.5" y="4" width="7.5" height="7.5" rx="2.8" />
      <path d="M3 20.5c.4-3.6 2.7-5.6 5.25-5.6s4.85 2 5.25 5.6z" />
      <rect x="14.5" y="6.5" width="5.5" height="5.5" rx="2.1" />
    </>
  ),
  activity: <path d="M5 20v-5a1.5 1.5 0 0 1 3 0v5zM10.5 20V9a1.5 1.5 0 0 1 3 0v11zM16 20v-8a1.5 1.5 0 0 1 3 0v8z" />,
  home: <path d="M4 11 12 4.5 20 11v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />,
  pin: <path d="M12 21s6.5-5.6 6.5-11a6.5 6.5 0 0 0-13 0C5.5 15.4 12 21 12 21z" />,
  search: <circle cx="10.5" cy="10.5" r="6" />,
  globe: <circle cx="12" cy="12" r="8.5" />,
  inbox: <path d="M6 5.5h12l2 8V19H4v-5.5z" />,
};

// Any name is accepted (an unknown one draws nothing); the known ones are suggested.
export type IconName = keyof typeof paths | (string & {});

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className}
      data-icon={name}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {BRAND_ICONS[name] ? (
        <g dangerouslySetInnerHTML={{ __html: BRAND_ICONS[name] }} />
      ) : (
        <>
          {duo[name] && <g className="duo">{duo[name]}</g>}
          {paths[name]}
        </>
      )}
    </svg>
  );
}

/** An agent: the logo's arch with two eyes (style D), pink whoever made it.
 * Every web agent waits on the owner, so its eyes look up and blink now and
 * then; once a decision is made it smiles (happy) or lowers its eyes (down). */
export function Agent({ happy = false, down = false, className = "" }: { color?: string; happy?: boolean; down?: boolean; className?: string }) {
  return (
    <svg className={"agent " + className + (happy ? " is-happy" : down ? " is-down" : "")} viewBox="0 0 40 40" aria-hidden="true">
      <path className="body" d="M4 19a16 16 0 0 1 32 0v14a6 6 0 0 1-6 6H10a6 6 0 0 1-6-6Z" fill="#FFB8D2" />
      <g className="look">
        <g className="eyes">
          <rect x="13.6" y="18" width="4.6" height="8" rx="2.3" fill="#111216" />
          <rect x="21.8" y="18" width="4.6" height="8" rx="2.3" fill="#111216" />
        </g>
        <g className="happy">
          <path d="M13 23.5q2.9-4.2 5.8 0M21.2 23.5q2.9-4.2 5.8 0" fill="none" stroke="#111216" strokeWidth="2.6" strokeLinecap="round" />
        </g>
      </g>
    </svg>
  );
}
