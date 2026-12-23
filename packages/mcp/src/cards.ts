/**
 * The MCP App card. One card (`@embassys/card`) shows every tool's request and
 * result, at a `ui://` URI that carries a digest of its HTML, because hosts
 * cache views separately from the tool list.
 */
import { cardDescription, CARD_URI, cardUri, type CardBuild } from '@embassys/card';

export const MCP_APP_MIME = 'text/html;profile=mcp-app';

/** ChatGPT's maker, as the request page names it (D142). */
const OPENAI = 'OpenAI';

/**
 * The card's build an assistant gets: OpenAI's the compact one, since
 * ChatGPT's plugin scan does not read one as large as the readable card;
 * every other the readable one, which directories such as Claude's ask to be
 * able to read (D286).
 */
export function cardBuildFor(maker?: string | null): CardBuild {
  return maker === OPENAI ? 'compact' : 'readable';
}

/**
 * Whether the card is in `resources/list` for `maker`'s assistants. Only
 * OpenAI's: every other host reads it at the address each tool names, as MCP
 * Apps hosts do, and directories such as Claude's read every resource a
 * server lists, where the readable card is most of a megabyte (D290).
 */
export function cardListedFor(maker?: string | null): boolean {
  return maker === OPENAI;
}

/** A tool's `_meta` naming the card in the build `maker` gets. */
export function cardMetaFor(
  meta: Record<string, unknown>,
  maker?: string | null,
): Record<string, unknown> {
  const uri = cardUri(cardBuildFor(maker));
  if (uri === CARD_URI || meta['openai/outputTemplate'] !== CARD_URI) return meta;
  return {
    ...meta,
    ui: { ...(meta.ui as object), resourceUri: uri },
    'openai/outputTemplate': uri,
  };
}

/**
 * The `_meta` the card's resource carries for MCP Apps hosts and ChatGPT, with
 * the server's brand. Only OpenAI's assistants get `ui.domain` (D251): ChatGPT's
 * review asks for it, and Claude refuses to draw a card whose domain is not its
 * own sandbox's.
 */
export function cardResourceMeta(
  publicUrl: string,
  brand?: string,
  maker?: string | null,
): Record<string, unknown> {
  return {
    // The card loads nothing: no network, no remote images, no frames.
    ui: {
      csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
      prefersBorder: true,
      ...(maker === OPENAI ? { domain: publicUrl } : {}),
    },
    'openai/widgetDescription': cardDescription(brand),
    'openai/widgetDomain': publicUrl,
  };
}

/** The `_meta` a tool carries to name the card. */
export function cardToolMeta(invoking: string, invoked: string): Record<string, unknown> {
  return {
    ui: { resourceUri: CARD_URI },
    'openai/outputTemplate': CARD_URI,
    'openai/toolInvocation/invoking': invoking,
    'openai/toolInvocation/invoked': invoked,
  };
}
