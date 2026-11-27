// Small shared pieces: avatars, badges, dialogs, menus and toasts.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { recordBrowserError } from "../diagnostics";
import { ErrorDetailsButton } from "./ErrorDetailsButton";
import { Agent, Icon, type IconName } from "./icons";
import { SkPage } from "./Skeleton";


function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

// The build renders pages to static HTML, where layout effects do nothing.
const useIsomorphicLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/** One of the five agent colours, stable for a person or assistant. */
export const colorFor = (id: string) => `var(--a${(hash(id) % 5) + 1})`;

/**
 * Initials on a squircle in one of the five pastels (style D: a person is a
 * squircle). `me` draws the signed-in person in ink, which no one else takes.
 */
export function Avatar({ id, name, size = "", me = false }: { id: string; name: string; size?: "" | "xl"; me?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  // Before the first paint, so the static page's grey placeholder turns
  // straight into the coloured squircle.
  useIsomorphicLayoutEffect(() => {
    // Set through the CSSOM: the app's CSP allows no style attributes.
    if (!ref.current || !id) return;
    ref.current.style.background = me ? "var(--ink)" : colorFor(id);
  }, [id, me]);
  // Nobody yet: the server-rendered page's placeholder.
  if (!id) return <span ref={ref} className={"av isle-av sk-avatar" + (size ? " " + size : "")} aria-hidden="true" />;
  return (
    <span ref={ref} className={"av isle-av" + (size ? " " + size : "") + (me ? " me" : "")} aria-hidden="true">
      {(name.trim()[0] || "?").toUpperCase()}
    </span>
  );
}

export function Tile({ icon, className = "tile" }: { icon: IconName; className?: string }) {
  return (
    <span className={className} aria-hidden="true">
      <Icon name={icon} />
    </span>
  );
}

type Tone = "" | "red" | "red strong" | "red wait" | "amb" | "blue" | "q";

export function Badge({ tone = "", icon, children, label }: { tone?: Tone; icon?: IconName; children: ReactNode; label?: string }) {
  return (
    <span className={"bdg" + (tone ? " " + tone : "")} aria-label={label}>
      {icon && <Icon name={icon} />}
      {children}
    </span>
  );
}

export const Badges = ({ children }: { children: ReactNode }) => <span className="bdgs">{children}</span>;

export function Pill({ tone, children }: { tone: "ok" | "warn"; children: ReactNode }) {
  return (
    <span className={"pill " + tone}>
      <i aria-hidden="true" />
      {children}
    </span>
  );
}

/**
 * An empty state. With an icon it sits in a flat soft well, the icon in a
 * soft circle, and the first step, when there is one, goes inside it
 * (`action`) rather than in a card beside it. Without one it is a plain line
 * of text, for a filter that matches nothing.
 */
export function Empty({ title, icon, children, action }: { title: string; icon?: IconName; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className={icon ? "empty well" : "empty"}>
      {icon && (
        <div className="eic">
          <Icon name={icon} />
        </div>
      )}
      <b>{title}</b>
      {children && <span>{children}</span>}
      {action && <div className="empty-act">{action}</div>}
    </div>
  );
}

/** Content on its way: grey rows, or a line of text such as "Signing you out…". */
export function Loading({ label }: { label?: string }) {
  if (!label) return <SkPage />;
  return (
    <div className="loading" role="status">
      {label}
    </div>
  );
}

export function Notice({ tone = "warn", children }: { tone?: "warn" | "error" | "info"; children: ReactNode }) {
  return (
    <div className={"notice " + tone} role={tone === "error" ? "alert" : "note"}>
      <div>{children}</div>
      {tone === "error" && <ErrorDetailsButton className="b sm error-details-link" />}
    </div>
  );
}

// ---------------------------------------------------------------- dialogs

/**
 * A modal on the native dialog element: focus is trapped and returned, Escape
 * closes it, and it is announced as a dialog. Content renders only while open.
 */
export function Dialog({
  title,
  open,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className={"sheet" + (wide ? " wide" : "")} aria-labelledby={id} onClose={onClose}>
      {open && (
        <>
          <div className="sheet-h">
            <h2 id={id}>{title}</h2>
            <button type="button" className="iconbtn sm" aria-label="Close dialog" onClick={onClose}>
              <span aria-hidden="true">×</span>
            </button>
          </div>
          <div className="sheet-b">{children}</div>
        </>
      )}
    </dialog>
  );
}

/** A form whose submit shows its error inline and blocks double submission. */
export function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      return true;
    } catch (e) {
      recordBrowserError(e);
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

export const FormError = ({ error }: { error: string }) => (
  error ? <div className="form-error" role="alert">
    <span>{error}</span>
    {error && <ErrorDetailsButton className="b sm error-details-link" />}
  </div> : null
);

// ---------------------------------------------------------------- menus

/** A "⋯" button with a small menu of actions. */
export function MoreMenu({ label, items }: { label: string; items: { label: string; onSelect: () => void; danger?: boolean }[] }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <div className="more rm" ref={wrap}>
      <button
        type="button"
        className="iconbtn sm"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="dots" />
      </button>
      {open && (
        <div className="menu pmenu" role="menu">
          {items.map((i) => (
            <button
              key={i.label}
              type="button"
              role="menuitem"
              className={"mi" + (i.danger ? " danger" : "")}
              onClick={() => {
                setOpen(false);
                i.onSelect();
              }}
            >
              {i.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- toasts

/** A decision's confirmation carries the agent: a happy hop after an
 * approval, eyes lowered after a decline. Other confirmations show a check. */
export type ToastMood = "happy" | "down";
const ToastContext = createContext<(message: string, mood?: ToastMood) => void>(() => {});
export const useToast = () => useContext(ToastContext);

export function Toasts({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<{ id: number; text: string; mood?: ToastMood }[]>([]);
  const next = useRef(0);
  const push = useCallback((text: string, mood?: ToastMood) => {
    const id = ++next.current;
    setItems((all) => [...all.slice(-2), { id, text, mood }]);
    setTimeout(() => setItems((all) => all.filter((t) => t.id !== id)), 7000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div className={"toast" + (t.mood ? " " + t.mood : "")} key={t.id}>
            {t.mood ? (
              <span className="tmark" aria-hidden="true">
                <Agent color="var(--a2)" happy={t.mood === "happy"} down={t.mood === "down"} />
              </span>
            ) : (
              <Icon name="check" />
            )}
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Copy text, or select it for the keyboard when the browser refuses. */
export async function copyText(text: string, fallback: HTMLElement | null) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (fallback) {
      const range = document.createRange();
      range.selectNodeContents(fallback);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    return false;
  }
}
