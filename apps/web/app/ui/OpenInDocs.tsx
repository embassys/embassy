// "Open in Google Docs", or whichever connector a record belongs to: a
// record's own page at its service, in a new tab. The owner's screens show it
// for every document (the owner can always open their own), and a write
// request for the document it changes. Only an https address on a connector's
// own site, by the origin of the catalog's `link` for it, is linked; anything
// else (a Notion page with no link, a made-up example) draws nothing.
import { connectorForUrl } from "../catalog";
import { Icon } from "./icons";

/** A record's https address when a connector opens it, or "". */
export function docsHref(url: unknown): string {
  return connectorForUrl(url) ? (url as string) : "";
}

/** A small page with three lines of text in the service's colour, as on iOS and Android. */
function DocsPageMark({ color }: { color: string }) {
  return (
    <svg className="doc-open-mark" viewBox="0 0 14 18" aria-hidden="true">
      <rect width="14" height="18" rx="2.5" fill={color} />
      <path d="M3.5 6.5h7M3.5 9.5h7M3.5 12.6h4.3" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** The control, named for its record ("Open Offsite plan in Google Docs") when the title is known. */
export function OpenInDocs({ url, title }: { url: unknown; title?: string }) {
  const connector = connectorForUrl(url);
  if (!connector?.open_label) return null;
  const name = title?.trim();
  // "Open in Google Docs" → "in Google Docs", to name the record before it.
  const where = connector.open_label.replace(/^Open\s+/, "");
  return (
    <a className="doc-open" href={url as string} target="_blank" rel="noopener noreferrer" data-doc-link aria-label={name ? `Open ${name} ${where}` : undefined}>
      <DocsPageMark color={connector.brand?.color ?? "#1E2A31"} />
      {connector.open_label}
      <Icon name="external" />
    </a>
  );
}
