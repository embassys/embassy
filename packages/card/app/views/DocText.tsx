import type { ComponentChildren } from "preact";
import { connectorForUrl } from "../presentation.ts";
import { useMemo } from "preact/hooks";

import { docBlocks, docUrl, onlySharedNote, type Span } from "../doc-text.ts";
import { Icon } from "../ui/icons.tsx";

// A document's text, drawn from parsed blocks. Every value is a text node:
// no markup from a document reaches the page, and links show only their words.
function Spans({spans}: {spans: Span[]}) {
  return <>{spans.map((s, i) => {
    let node: ComponentChildren = s.text;
    if (s.code) node = <code>{node}</code>;
    if (s.italic) node = <em>{node}</em>;
    if (s.bold) node = <strong>{node}</strong>;
    return <span key={i}>{node}</span>;
  })}</>;
}

export function DocText({text, class: className = ""}: {text: string; class?: string}) {
  const blocks = useMemo(() => docBlocks(text), [text]);
  return <div class={"doc-text " + className}>{blocks.map((block, i) => {
    switch (block.kind) {
      case "heading": {
        // Document headings sit under the card's own: h4 to h6.
        const Tag = (block.level <= 1 ? "h4" : block.level === 2 ? "h5" : "h6") as "h4";
        return <Tag key={i} class={"doc-h" + Math.min(block.level, 4)}><Spans spans={block.spans} /></Tag>;
      }
      case "list": {
        const Tag = (block.ordered ? "ol" : "ul") as "ul";
        return <Tag key={i}>{block.items.map((item, j) => <li key={j} style={item.depth ? {marginLeft: `${item.depth * 1.2}em`} : undefined}>
          <Spans spans={item.spans} /></li>)}</Tag>;
      }
      case "table": return <div key={i} class="doc-table"><table>
        {block.header && <thead><tr>{block.header.map((cell, j) => <th key={j}><Spans spans={cell} /></th>)}</tr></thead>}
        <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, j) => <td key={j}><Spans spans={cell} /></td>)}</tr>)}</tbody>
      </table></div>;
      case "quote": return <blockquote key={i}><Spans spans={block.spans} /></blockquote>;
      case "code": return <pre key={i}><code>{block.text}</code></pre>;
      case "rule": return <hr key={i} />;
      default: return <p key={i}><Spans spans={block.spans} /></p>;
    }
  })}</div>;
}

/**
 * A document's own address, opened through the host on request, offered only
 * where it opens for the person using the assistant (`opens`, from the
 * result's view.can_open). Elsewhere a quiet line says who can open it, so
 * nobody is sent to Google's request-access page.
 */
export function OpenInDocs({url, opens, title, owner, openLink}: {
  url: unknown; opens: boolean; title?: string; owner?: string; openLink?: (url: string) => void;
}) {
  const href = docUrl(url);
  if (!openLink || !href) return null;
  if (!opens) return <p class="doc-access"><Icon name="lock" size={13} />{onlySharedNote(owner)}</p>;
  // The connector's own label ("Open in Google Docs"), by the link's origin.
  const label = connectorForUrl(href)?.open_label ?? "Open in Google Docs";
  const where = label.replace(/^Open\s+/, "");
  return <button type="button" class="quiet open-doc" onClick={() => openLink(href)}
    aria-label={title ? `Open ${title} ${where}` : undefined}>
    <Icon name="external" size={14} />{label}
  </button>;
}
