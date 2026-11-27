// The rows of a request's card: a label on the left and the current choice on
// the right. A row opens its choice in a popover under it, or in place.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Dialog } from "../../ui/bits";
import { Icon } from "../../ui/icons";

export function CardRow({
  id,
  label,
  sub,
  value,
  open = false,
  onToggle,
  onOpen,
  onClose,
  inline = false,
  children,
  data,
}: {
  id: string;
  label: string;
  sub?: ReactNode;
  value: ReactNode;
  open?: boolean;
  /** Without it, or `onOpen`, the row only reads. */
  onToggle?: () => void;
  /** Opens a dialog or another page instead of opening in place. */
  onOpen?: () => void;
  /** Closes a popover on a click outside it or Escape. */
  onClose?: () => void;
  /** Opens under the row in place, rather than in a popover. */
  inline?: boolean;
  children?: ReactNode;
  data?: Record<string, string>;
}) {
  const row = useRef<HTMLDivElement>(null);
  const pop = !inline && !!onClose;
  useEffect(() => {
    if (!open || !pop) return;
    const down = (e: PointerEvent) => !row.current?.contains(e.target as Node) && onClose!();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose!();
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, pop, onClose]);
  const inner = (
    <>
      <span className="rq-k">
        {label}
        {sub && <small>{sub}</small>}
      </span>
      <span className="rq-v">
        <span className="rq-vt">{value}</span>
        {(onToggle || onOpen) && <Icon name="chevron" className="rq-chev" />}
      </span>
    </>
  );
  return (
    <div className={"rq-row" + (inline ? " inline" : "") + (open ? " open" : "")} ref={row} {...data}>
      {onToggle ? (
        <button type="button" className="rq-tap" aria-expanded={open} aria-controls={id} onClick={onToggle}>
          {inner}
        </button>
      ) : onOpen ? (
        <button type="button" className="rq-tap" aria-haspopup="dialog" onClick={onOpen}>
          {inner}
        </button>
      ) : (
        <div className="rq-tap">{inner}</div>
      )}
      {onToggle && open && (
        <div className={pop ? "rq-pop" : "rq-open"} id={id}>
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * What a switch means, opened from the ⓘ beside its label: a title and a few
 * plain sentences. The phone apps show the same words.
 */
export interface RowInfo {
  title: string;
  text: string;
}

/**
 * Embassy's addition (D237): what checking each result first means, beside
 * that switch wherever it appears (approving a request, a permission's page).
 * Reads of any kind; a write's "Confirm each one" says what it does in its own line.
 */
export const CHECK_EACH_INFO: RowInfo = {
  title: "Check each result first",
  text: "When this is on, each time their agent reads something under this permission, you see the result first and approve or refuse it. Nothing is shared until you approve. If what you checked changes before their agent collects it, it isn’t sent. Without it, each read is shared straight away.",
};

/** A row whose choice is a switch, or a fixed one with a lock, with an optional ⓘ that explains it. */
export function SwitchRow({ label, sub, checked, onChange, locked, name, data, info }: {
  label: string;
  sub?: ReactNode;
  checked: boolean;
  onChange?: (on: boolean) => void;
  /** Always on, said with a lock instead of the switch. */
  locked?: string;
  name?: string;
  data?: Record<string, string>;
  /** Opens a dialog saying what the switch means. */
  info?: RowInfo;
}) {
  const [explained, setExplained] = useState(false);
  const id = useId();
  // The ⓘ sits inside the label, beside its words; the switch is still named by
  // its words alone, and a press on the ⓘ never flips it.
  const words = (
    <span className="rq-k">
      <span className="rq-kt">
        <span id={`${id}-k`}>{label}</span>
        {info && (
          <button
            type="button"
            className="rq-info"
            aria-label={`What “${label}” means`}
            aria-haspopup="dialog"
            onClick={(e) => {
              e.preventDefault();
              setExplained(true);
            }}
            data-row-info
          >
            <Icon name="info" />
          </button>
        )}
      </span>
      {sub && <small id={`${id}-s`}>{sub}</small>}
    </span>
  );
  // Outside the label, so a press inside it never reaches the switch.
  const dialog = info && (
    <Dialog title={info.title} open={explained} onClose={() => setExplained(false)}>
      <p data-row-info-text>{info.text}</p>
      <div className="acts-row">
        <span className="sp" />
        <button type="button" className="b sm primary" onClick={() => setExplained(false)}>
          Got it
        </button>
      </div>
    </Dialog>
  );
  if (locked)
    return (
      <div className="rq-row" {...data}>
        <div className="rq-tap">
          {words}
          <span className="rq-v rq-lock">
            <Icon name="lock" />
            {locked}
          </span>
        </div>
        {dialog}
      </div>
    );
  return (
    <div className="rq-row" {...data}>
      <label className="rq-tap switch">
        {words}
        <input
          type="checkbox"
          role="switch"
          name={name}
          checked={checked}
          onChange={(e) => onChange?.(e.target.checked)}
          {...(info ? { "aria-labelledby": `${id}-k`, "aria-describedby": sub ? `${id}-s` : undefined } : {})}
        />
        <i className="sw-ui" aria-hidden="true" />
      </label>
      {dialog}
    </div>
  );
}
