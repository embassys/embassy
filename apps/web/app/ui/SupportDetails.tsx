// Ids only support needs, such as a trace ID or a client ID: folded away under
// "Details for support" at the end of a page, each with its own Copy, and
// anything else only support needs (an agent's updates).
import { useRef, useState, type ReactNode } from "react";
import { copyText } from "./bits";

export function SupportDetails({ items, children }: { items: [label: string, value: string][]; children?: ReactNode }) {
  const shown = items.filter(([, value]) => value);
  if (!shown.length && !children) return null;
  return (
    <details className="support" data-support>
      <summary>Details for support</summary>
      <dl className="box facts">
        {shown.map(([label, value]) => (
          <CopyRow key={label} label={label} value={value} />
        ))}
      </dl>
      {children}
    </details>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const code = useRef<HTMLElement>(null);
  return (
    <div>
      <dt>{label}</dt>
      <dd className="trace">
        <code ref={code}>{value}</code>
        <button type="button" className="b sm quiet" onClick={async () => setCopied(await copyText(value, code.current))}>
          {copied ? "Copied" : "Copy"}
        </button>
      </dd>
    </div>
  );
}
