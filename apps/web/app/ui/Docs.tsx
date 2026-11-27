// Google Docs requests and permissions: the search a document read covers,
// drawn as chips like an email search's, and the one exact change a write
// makes, drawn from its own inputs: the new document's title and content,
// the text added at the end, the text replaced and what replaces it, or the
// comment, with a link to open the document in Google Docs. The service names
// no title for a document a write changes, so the link is the way to see it.
import { templateSlug } from "../format";
import { docLink } from "../plain";
import { LongText } from "../pages/Records";
import { OpenInDocs } from "./OpenInDocs";

/** The words a document search covers ("offsite"), or "" for any other template. */
export function docQuery(ref: string, params: Record<string, unknown> | null | undefined) {
  const q = params?.query;
  return templateSlug(ref) === "docs.search" && typeof q === "string" ? q.trim() : "";
}

/** The Which documents card: the search's words as one chip, as the Which emails card draws a field. */
export function WhichDocuments({ query }: { query: string }) {
  return (
    <div className="slist which" data-which-documents>
      <div className="sw-flow">
        <span className="sw-chip words" data-chip>
          <span className="sr-only">Has the words “{query}” in its title or text</span>
          <span className="k" aria-hidden="true">
            Has the words
          </span>
          <span className="v" aria-hidden="true">
            “{query}”
          </span>
        </span>
      </div>
      <p className="sw-note">Searches titles and text. Opening a document it finds is covered too.</p>
    </div>
  );
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** One document change's own values, in reading order, as label and text. */
export function docChangeRows(ref: string, params: Record<string, unknown>): { label: string; value: string; long?: boolean; strong?: boolean }[] {
  const p = params || {};
  switch (templateSlug(ref)) {
    case "docs.create":
      return [
        { label: "Title", value: text(p.title) || "Untitled", strong: true },
        { label: "Content", value: text(p.content) || "Empty", long: true },
      ];
    case "docs.append":
      return [{ label: "Adds at the end", value: text(p.content ?? p.text), long: true }];
    case "docs.replace":
      return [
        { label: "Find", value: `“${text(p.find)}”`, strong: true },
        { label: "Replace with", value: text(p.replace_with) ? `“${text(p.replace_with)}”` : "Nothing: every match is removed" },
        { label: "Matching", value: p.match_case ? "Only with the same capitals" : "Any capitals" },
      ];
    case "docs.comment":
      return [
        ...(text(p.quote) ? [{ label: "About", value: `“${text(p.quote)}”` }] : []),
        { label: "Comment", value: text(p.content ?? p.text), long: true },
      ];
    default:
      return [];
  }
}

/** The change a document write would make, with "Open in …" for the document it changes. */
export function DocChange({ template, params }: { template: string; params: Record<string, unknown> }) {
  const rows = docChangeRows(template, params);
  const link = docLink(params?.document ?? params?.document_id, template);
  return (
    <div className="doc-change" data-doc-change={templateSlug(template).replace("docs.", "")}>
      {rows.map((r) => (
        <div className="dc-row" key={r.label}>
          <span className="dc-l">{r.label}</span>
          {r.long ? (
            <div className="dc-v">
              <LongText text={r.value} label="Show all of it" />
            </div>
          ) : (
            <span className={"dc-v" + (r.strong ? " strong" : "")}>{r.value}</span>
          )}
        </div>
      ))}
      {link && (
        <div className="dc-row">
          <span className="dc-l">Document</span>
          <span className="dc-v">
            <OpenInDocs url={link} />
          </span>
        </div>
      )}
    </div>
  );
}
