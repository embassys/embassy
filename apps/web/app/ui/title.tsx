// A place's title and the line under it. Titles carry no decoration since
// 2026-10-04; art appears in empty states only. Activity's title menu
// (2026-10-10) was replaced the same day by a segmented control.
import type { ReactNode } from "react";

type Kind = "home" | "people" | "activity" | "connections" | "agents" | "plain";

/** The title and the line under it. */
export function PageTitle({ kind, title, children }: { kind: Kind; title: string; children?: ReactNode }) {
  return (
    <header className={"vh vh-" + kind}>
      <div>
        <h1>
          <span className="tt">{title}</span>
        </h1>
        {children}
      </div>
    </header>
  );
}
