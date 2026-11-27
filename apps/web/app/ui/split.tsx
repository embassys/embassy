// A list beside the item chosen from it, on a wide screen (D186, D254): the
// list and the item side by side, as on the Mac, the iPad and a phone that
// opens to a wide display; narrower, one or the other at its own address.
import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";

/** Two panes from this width, as in the stylesheet's `.split` rules. */
const WIDE = "(min-width: 1100px)";

const subscribe = (changed: () => void) => {
  const media = window.matchMedia(WIDE);
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
};

/** Whether the screen shows two panes now. */
export const isWide = () => typeof window !== "undefined" && window.matchMedia(WIDE).matches;

/** Whether the screen shows two panes, kept current as the window changes. One pane while the server renders. */
export function useWide() {
  return useSyncExternalStore(subscribe, isWide, () => false);
}

const Beside = createContext(false);

/** Whether this page is the item beside its list on a wide screen, so deciding stays beside the list. */
export function useBeside() {
  const wide = useWide();
  return useContext(Beside) && wide;
}

/**
 * The list in one column and the item in the other. `chosen` says the item
 * has its own address, so a narrow screen shows it alone; with no item, the
 * list takes the whole width.
 */
export function Split({ list, item, chosen, className }: { list: ReactNode; item?: ReactNode; chosen: boolean; className: string }) {
  return (
    <div className={"split " + className + (chosen ? " has-item" : "") + (item ? "" : " alone")}>
      <div className="split-col">{list}</div>
      {item && (
        <div className="split-pane">
          <Beside.Provider value={true}>{item}</Beside.Provider>
        </div>
      )}
    </div>
  );
}
