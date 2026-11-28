/**
 * Who makes the assistant behind a request, and so which company will see
 * what it gets (D142). Never from the name a client chose for itself, which
 * anyone can set: from where the server reached it. A client that registered
 * with a metadata document is named by that document's address, which the
 * server fetched; any other is named by the addresses it is sent back to
 * after sign-in, where its tokens go. A host on a known AI company's domain
 * is named as that company; any other is shown by its domain.
 */
import { REMOTE_CLIENT } from './cross-server.ts';

/** The client API's `agent_maker`, Embassy's own field beside Envoy's `agent_name`. */
export type AssistantMaker =
  /** Made by `name` (a known AI company, else null) at `domain`, which sees what it gets. */
  | { kind: 'company'; name: string | null; domain: string }
  /** A program on the asker's own computer: what it gets stays there unless it sends it on. */
  | { kind: 'local'; name: null; domain: null }
  /** An assistant on `server`, another server, which this one cannot see behind. */
  | { kind: 'other_server'; name: null; domain: null; server: string }
  /** This server's own app: no assistant's maker sees it. */
  | { kind: 'this_server'; name: null; domain: null }
  /** Nothing tells who made it. */
  | { kind: 'unknown'; name: null; domain: null };

/** AI companies by the domains their assistants sign in from, most specific first. */
const KNOWN: readonly [domain: string, name: string][] = [
  ['claude.ai', 'Anthropic'],
  ['claude.com', 'Anthropic'],
  ['anthropic.com', 'Anthropic'],
  ['chatgpt.com', 'OpenAI'],
  ['openai.com', 'OpenAI'],
  ['gemini.google.com', 'Google'],
  ['google.com', 'Google'],
  ['copilot.microsoft.com', 'Microsoft'],
  ['microsoft.com', 'Microsoft'],
  ['mistral.ai', 'Mistral AI'],
  ['perplexity.ai', 'Perplexity'],
  ['x.ai', 'xAI'],
  ['grok.com', 'xAI'],
  ['muse.ai', 'Meta'],
  // Muse's agent registers from here as well as from muse.ai; the rest of meta.ai is Meta AI.
  ['agent.meta.ai', 'Meta'],
  ['meta.ai', 'Meta'],
  ['cursor.com', 'Anysphere'],
  ['cursor.sh', 'Anysphere'],
];

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function httpsHost(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' ? url.hostname.toLowerCase().replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

function isLoopback(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  } catch {
    return false;
  }
}

/** The company at a host: a known one by its domain or a subdomain of it, else the host itself. */
export function makerAt(host: string): AssistantMaker {
  const known = KNOWN.find(([domain]) => host === domain || host.endsWith(`.${domain}`));
  return known
    ? { kind: 'company', name: known[1], domain: known[0] }
    : { kind: 'company', name: null, domain: host };
}

/**
 * Who makes the assistant `clientId`, from its metadata document's address
 * or the addresses it registered; `redirects` is null for a client this
 * server does not know, and `holderUsername` names the server a stand-in's
 * assistant is on (`ann@acme`).
 */
export function assistantMaker(
  clientId: string,
  redirects: string[] | null,
  holderUsername: string | null,
): AssistantMaker {
  if (clientId === 'app') return { kind: 'this_server', name: null, domain: null };
  if (clientId.startsWith(REMOTE_CLIENT)) {
    const server = holderUsername?.split('@')[1];
    return server
      ? { kind: 'other_server', name: null, domain: null, server }
      : { kind: 'unknown', name: null, domain: null };
  }
  const documented = httpsHost(clientId);
  if (documented) return makerAt(documented);
  const hosts = [...new Set((redirects ?? []).map(httpsHost).filter((h) => h !== null))];
  // Sent back to one company's addresses only; several would be a guess.
  if (hosts.length > 0) {
    const makers = [...new Set(hosts.map((h) => makerAt(h).domain))];
    return makers.length === 1 ? makerAt(hosts[0]!) : { kind: 'unknown', name: null, domain: null };
  }
  if (redirects?.length && redirects.every(isLoopback))
    return { kind: 'local', name: null, domain: null };
  return { kind: 'unknown', name: null, domain: null };
}
