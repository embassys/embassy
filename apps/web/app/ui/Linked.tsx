// Provider text with its links drawn as links, the same way the MCP card draws
// them (`@embassys/design/links`, D241): a Markdown link (`[Read it](https://…)`,
// as the server writes an email's anchors) shows its words, a bare web address
// its host and the start of its path (`example.com/news/…`), a mail address
// itself. Each is titled with the whole address and opens in a new tab with
// no referrer. Only http, https and mailto addresses are ever links.
import { linkParts } from "@embassys/design/links";
import { useMemo } from "react";

export function Linked({ text }: { text: string }) {
  const parts = useMemo(() => linkParts(text), [text]);
  return (
    <>
      {parts.map((part, i) =>
        typeof part === "string" ? (
          part
        ) : (
          <a key={i} href={part.href} title={part.title} target="_blank" rel="noopener noreferrer">
            {part.text}
          </a>
        ),
      )}
    </>
  );
}
