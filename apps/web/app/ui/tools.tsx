// Tools (D263): what your agents may do with each of your accounts, one
// row per thing they can do with it ("Read emails", "Send email"), each
// Allowed, Ask each time or Blocked, and email and calendar tools also Auto
// where the service offers it (D264). A connector's page sets it for all
// your agents; an agent's page sets one agent apart from them. The Apple and
// Android apps say the same, in the same words.
import type { ToolState } from "@embassys/contracts";
import { useState, type FormEvent, type ReactNode } from "react";
import { brand } from "../brand";
import { kindIcon, kindOf } from "../format";
import { Dialog, FormError } from "./bits";

/** Every choice, in the order they are offered, each with what it does. */
export const TOOL_STATES: { state: ToolState; title: string; line: string }[] = [
  { state: "allowed", title: "Allowed", line: "Agents do it straight away." },
  { state: "auto", title: "Auto", line: "Lets routine uses through and asks you about the rest." },
  { state: "ask", title: "Ask each time", line: "Each time waits until you see what it would do and say yes." },
  { state: "blocked", title: "Blocked", line: "Agents can’t do it." },
];

/** What a service before Auto offers for every tool. */
const EVERY_SERVER: ToolState[] = ["allowed", "ask", "blocked"];

/** The choices one tool offers, in order: those the service names, else the three every service has. */
export const choicesOf = (tool: { choices?: ToolState[] | undefined }) =>
  TOOL_STATES.filter((x) => (tool.choices ?? EVERY_SERVER).includes(x.state));

/** "Allowed", "Ask each time", "Blocked"; a setting this build does not know, as the service says it. */
export const toolStateWord = (state: string) =>
  TOOL_STATES.find((x) => x.state === state)?.title ?? state.replaceAll("_", " ").replace(/^./, (x) => x.toUpperCase());

/** Sending email shows a paper plane; every other tool, its kind of data. */
export const toolIcon = (tool: { effect: string }, slug: string) => (tool.effect === "write" && kindOf(slug) === "mail" ? "send" : kindIcon(slug));

/**
 * The choice for one tool, opened from its row: the three states, each
 * with what it does, saved with Save. `extra` sits under them, such as the
 * time limit of a read.
 */
export function ToolDialog({
  title,
  lede,
  state,
  choices,
  open,
  busy,
  error,
  onClose,
  onSave,
  children,
}: {
  title: string;
  lede: string;
  state: string;
  /** What the tool can be set to; the three every service has when left out. */
  choices?: ToolState[] | undefined;
  open: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (state: ToolState) => void;
  children?: ReactNode;
}) {
  const [picked, setPicked] = useState(state);
  const offered = choicesOf({ choices });
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (offered.some((x) => x.state === picked)) onSave(picked as ToolState);
  };
  return (
    <Dialog title={title} open={open} onClose={onClose}>
      <form onSubmit={save} data-tool-editor>
        <p className="note">{lede}</p>
        <fieldset className="choices">
          <legend className="sr-only">{title}</legend>
          {offered.map((x) => (
            <label key={x.state} className="choice-row tl-choice">
              <input type="radio" name="tool-state" value={x.state} checked={picked === x.state} onChange={() => setPicked(x.state)} data-tool-choice={x.state} />
              <span>
                <b>{x.title}</b>
                <small>{x.state === "auto" ? `${brand().name} ${x.line.charAt(0).toLowerCase()}${x.line.slice(1)}` : x.line}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {children}
        <FormError error={error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={busy || picked === state} data-tool-save>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
