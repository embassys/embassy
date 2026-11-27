/**
 * The MCP App card. One card (`@embassys/card`) shows every tool's request and
 * result, at a `ui://` URI that carries a digest of its HTML, because hosts
 * cache views separately from the tool list.
 */
import { cardDescription, CARD_URI } from '@embassys/card';

export const MCP_APP_MIME = 'text/html;profile=mcp-app';

/** ChatGPT's maker, as the request page names it (D142). */
const OPENAI = 'OpenAI';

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
