import { useMemo } from 'preact/hooks';
import { emailHtml } from '../email-html.ts';
import { linkParts } from '@embassys/design/links';

type Props = { html: string; text?: string; openLink?: (url: string) => void };

/**
 * A link the card draws asks the host to open it (MCP Apps `ui/open-link`),
 * never navigates the card's own frame. Without that host API it is text.
 */
function follow(event: MouseEvent, openLink: ((url: string) => void) | undefined) {
  const link = (event.target as Element | null)?.closest?.('a');
  if (!link) return;
  event.preventDefault();
  const url = link.getAttribute('href');
  if (url) openLink?.(url);
}

/**
 * Plain text with its links: a Markdown link (`[Read it](https://…)`, as the
 * server writes an email's anchors) shows its words, a bare web address its
 * host and the start of its path, a mail address itself, each with the whole
 * address as its title. Where the host cannot open links they are their words,
 * still titled with where they lead.
 */
export function LinkedText({text, openLink}: {text: string; openLink?: (url: string) => void}) {
  const parts = useMemo(() => linkParts(text), [text]);
  return <>{parts.map((part, i) => typeof part === 'string' ? part
    : openLink ? <a key={i} href={part.href} title={part.title} rel="noopener noreferrer" target="_blank"
      onClick={event => follow(event, openLink)} onAuxClick={event => event.preventDefault()}>{part.text}</a>
    : <span key={i} title={part.title}>{part.text}</span>)}</>;
}

export function EmailBody({html, text, openLink}: Props) {
  const clean = useMemo(() => emailHtml(html), [html]);
  if (!clean) return text ? <div class="email-body"><LinkedText text={text} openLink={openLink} /></div>
    : <p class="sharing-note">This email has no displayable message content.</p>;
  return <div class="email-body email-html" onAuxClick={event => event.preventDefault()}
    onClick={event => follow(event, openLink)} dangerouslySetInnerHTML={{__html: clean}} />;
}
