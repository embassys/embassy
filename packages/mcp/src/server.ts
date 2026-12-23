/**
 * The server's MCP server. Tools are generated from connector capabilities
 * (`tools/capability.ts`), so a new connector or capability needs no change
 * here; the helper tools are in `tools/`, what results say in `results.ts` and
 * `copy.ts`, and the identifiers on the wire in `protocol-ids.ts`.
 */
import type { ConnectorRegistry } from '@embassys/connector-sdk';
import {
  AccessError,
  appLinks,
  pollingDecisions,
  throttled,
  type AppLinks,
  type Decisions,
  type MayHold,
  type Permissions,
  type ShouldThrottle,
} from '@embassys/core';
import type { Presenter } from './results.ts';
import { parseId } from '@embassys/storage';
import { cardHtml, cardTitle, cardUri, versionJson, type CardBrand } from '@embassys/card';
import {
  createMcpHandler,
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import {
  cardBuildFor,
  cardListedFor,
  cardMetaFor,
  cardResourceMeta,
  MCP_APP_MIME,
} from './cards.ts';
import { disconnectedText, instructions } from './copy.ts';
import { registerEvents, type McpEventsPort } from './events.ts';
import type { QuestionsPort } from './questions.ts';
import {
  CARD_HASH,
  CARD_URI_TEMPLATE,
  FILES_EXTENSION,
  SERVER_NAME,
  VERSION_URI,
} from './protocol-ids.ts';
import { capabilityNamed, hasFiles, opensRecords } from './registry.ts';
import { disconnectedResult, failure, refused } from './results.ts';
import { registerSkills, skillText } from './skills.ts';
import {
  capabilitySchema,
  QUESTION_TOOLS,
  runCapability,
  toolsFor,
  type AccessQuery,
  type McpCaller,
  type McpDeps,
  type Tool,
  type CustomActions,
} from './tools/index.ts';

export type { AccessQuery, CallToolResult, McpCaller };

/** What the instructions add where questions between agents are served (D259). */
const QUESTIONS_INSTRUCTIONS =
  " To ask another person's agent, or another of the user's own agents, a question, use ask_agent: " +
  'the person approves it in Embassys first, and the answer comes back by calling ask_agent again with question_id. ' +
  'An agent that takes questions answers them with answer_question; read_questions lists those waiting for it.';

/** Said while Auto is offered (D264): the server reads the reason a call gives. */
const AUTO_INSTRUCTIONS =
  ' The user may set email and calendar tools to Auto: give purpose on every call, one honest sentence of why. ' +
  'The server checks a routine call against it and may approve it at once; anything else waits for the user.';

export interface EmbassyMcpOptions {
  registry: ConnectorRegistry;
  permissions: Permissions;
  publicUrl: string;
  /** Where the app's pages are, for links in results; the server's own at `publicUrl` by default. */
  links?: AppLinks;
  /**
   * The brand the card names to hosts and shows (D89, D113): its name, and
   * Embassys' outlines only with `EMBASSYS_WORDMARK`; Embassys' by default.
   */
  brand?: CardBrand;
  version?: string;
  /**
   * The `view.kind` a read's result names, as the card knows it (its
   * contract's operation, such as `email.search`); the capability ID if none.
   */
  viewKind?: (capabilityId: string) => string | undefined;
  /**
   * How the card draws a result of a capability it has no view of its own
   * for, from the apps' catalog (`_meta["ai.embassys/presentation"]`); none
   * for one it knows.
   */
  presentation?: Presenter;
  /**
   * Sends a call whose target names a person on another server
   * (`username@server`) to that server and returns its answer; null when the
   * target is someone here, who is asked here.
   */
  remote?: (
    caller: McpCaller,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<CallToolResult | null>;
  /**
   * The caller's access listing, as `list_grants` and `GET /v1/access` give it:
   * `{ role, grants, saved_links, next_cursor }`. Without one, the listing
   * names each permission by its capability and does not page.
   */
  listAccess?: (caller: McpCaller, query: AccessQuery) => Promise<Record<string, unknown>>;
  /**
   * How long a call waits for the user's own decision once they opened the
   * page to decide it from their client's question; 60 seconds by default.
   */
  waitMs?: number;
  /**
   * Wakes that wait once the decision is made (D135); left out, it checks
   * after 1, 2 and 4 seconds, then every 5.
   */
  decisions?: Decisions;
  /** Asked before that wait; a refusal answers what the call came to at once. */
  mayHold?: MayHold;
  /** MCP events (`events/subscribe`); without them the methods are not served. */
  events?: McpEventsPort;
  /**
   * Questions between agents (D259): `ask_agent`, `read_questions` and
   * `answer_question`; without them the tools are not offered.
   */
  questions?: QuestionsPort;
  /** Whether people may set tools to Auto (D264): the instructions ask agents to give `purpose`. */
  auto?: boolean;
  /** A limiter asked before each tool call and event method (`mcp.tool`, `mcp.events`); left out, nothing is limited. */
  shouldThrottle?: ShouldThrottle;
  /** Custom actions (D208): which capabilities are not tools of their own, and who may find and run each. */
  actions?: CustomActions;
  /**
   * Tools not offered to one company's assistants, by the company's name as
   * the request page gives it (D142, D251), such as `{ OpenAI: ['read_location'] }`:
   * they are not listed, not in the skill and not run for them. Left out,
   * every assistant gets every tool.
   */
  hiddenFrom?: Readonly<Record<string, readonly string[]>>;
}

export class EmbassyMcp {
  private readonly options: EmbassyMcpOptions;
  private readonly deps: McpDeps;
  /** The skill's text, by the maker it was written for ('' for every other). */
  private readonly skills = new Map<string, string>();

  constructor(options: EmbassyMcpOptions) {
    this.options = options;
    this.deps = {
      registry: options.registry,
      permissions: options.permissions,
      publicUrl: options.publicUrl,
      links: options.links ?? appLinks(options.publicUrl),
      viewKind: options.viewKind ?? (() => undefined),
      presentation: options.presentation,
      remote: options.remote,
      listAccess: options.listAccess,
      waitMs: options.waitMs ?? 60_000,
      decisions: options.decisions ?? pollingDecisions,
      mayHold: options.mayHold ?? (async () => true),
      shouldThrottle: options.shouldThrottle,
      questions: options.questions,
    };
  }

  /** A fresh server for one request, acting for `caller`. */
  async server(caller: McpCaller): Promise<McpServer> {
    const { registry, links } = this.deps;
    // Who the user is, so an assistant can target their own data without asking them.
    const you = await this.options.permissions.person(caller.userId);
    const server = new McpServer(
      { name: SERVER_NAME, version: this.options.version ?? '0.0.0' },
      {
        instructions:
          instructions(you, opensRecords(registry)) +
          (this.options.actions
            ? ' For a service without a tool of its own, use find_actions, then get_action, then run_action.'
            : '') +
          (this.options.questions ? QUESTIONS_INSTRUCTIONS : '') +
          (this.options.auto ? AUTO_INSTRUCTIONS : ''),
      },
    );
    this.registerCard(server, caller.maker);
    const { hiddenFrom } = this.options;
    const hidden = new Set(
      caller.maker && hiddenFrom && Object.hasOwn(hiddenFrom, caller.maker)
        ? hiddenFrom[caller.maker]
        : [],
    );
    for (const tool of [
      ...toolsFor(registry, this.options.actions),
      ...(this.options.questions ? QUESTION_TOOLS : []),
    ])
      if (!hidden.has(tool.name)) this.registerTool(server, tool, caller);
    if (this.options.events)
      registerEvents(server, caller, this.options.events, (method) =>
        throttled(this.options.shouldThrottle, {
          kind: 'mcp.events',
          method,
          userId: caller.userId,
          clientId: caller.clientId,
        }),
      );
    const key = hidden.size ? caller.maker! : '';
    let skill = this.skills.get(key);
    if (skill === undefined) this.skills.set(key, (skill = skillText(registry, hidden)));
    registerSkills(server, skill);
    if (hasFiles(registry))
      server.server.registerCapabilities({
        extensions: { [FILES_EXTENSION]: { downloads: true } },
      } as Parameters<typeof server.server.registerCapabilities>[0]);
    if (caller.disconnected) {
      // The same tools are listed, and every call, before its arguments are
      // checked, answers only the way back.
      const url = links.allowAssistant(caller.disconnected.credentialId);
      const answer = disconnectedResult(url, disconnectedText(url));
      server.server.setRequestHandler('tools/call', () => answer);
    }
    return server;
  }

  /** The card, with the server's brand, and the resource that names the current one. */
  private registerCard(server: McpServer, maker: McpCaller['maker']) {
    const { publicUrl } = this.deps;
    const brand = this.options.brand?.name;
    const meta = cardResourceMeta(publicUrl, brand, maker);
    const build = cardBuildFor(maker);
    const html = cardHtml(this.options.brand, build);
    const uri = cardUri(build);
    // Listed for OpenAI's assistants only (D290); the template below serves
    // this address to every other, unlisted.
    if (cardListedFor(maker))
      server.registerResource(
        uri,
        uri,
        { title: cardTitle(brand), mimeType: MCP_APP_MIME, _meta: meta },
        async (uri) => ({
          contents: [{ uri: uri.href, mimeType: MCP_APP_MIME, text: html, _meta: meta }],
        }),
      );
    // Any card address: the current one, and an earlier build's, which a host
    // that cached an older tool list asks for; it gets this card, which reads
    // the same results (D140).
    server.registerResource(
      'card-earlier',
      new ResourceTemplate(CARD_URI_TEMPLATE, { list: undefined }),
      { title: cardTitle(brand), mimeType: MCP_APP_MIME, _meta: meta },
      async (uri, { hash }) => {
        if (typeof hash !== 'string' || !CARD_HASH.test(hash))
          throw new ResourceNotFoundError(uri.href);
        return { contents: [{ uri: uri.href, mimeType: MCP_APP_MIME, text: html, _meta: meta }] };
      },
    );
    // The card asks this whether a newer card was deployed since it was drawn.
    server.registerResource(
      VERSION_URI,
      VERSION_URI,
      { title: 'Card version', mimeType: 'application/json' },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: 'application/json', text: versionJson(build) }],
      }),
    );
  }

  /** Registers `tool`: each call is asked of the limiter first, and a refusal it throws is answered as one. */
  private registerTool(server: McpServer, tool: Tool, caller: McpCaller) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema,
        // Directories such as Claude's read the name from annotations.title, not the tool's title.
        annotations: { title: tool.title, ...tool.annotations },
        ...(tool.meta ? { _meta: cardMetaFor(tool.meta, caller.maker) } : {}),
      },
      async (args: Record<string, unknown>, request) => {
        const held = await this.held(caller, tool.name, tool.target?.(args) ?? null);
        if (held) return held;
        try {
          return await tool.handle({ deps: this.deps, caller, request }, args);
        } catch (error) {
          if (error instanceof AccessError) return refused(error, this.deps.links);
          throw error;
        }
      },
    );
  }

  /** A tool call the limiter holds back: answered `rate_limited` with `retry_after`; null to go on. */
  private async held(
    caller: McpCaller,
    tool: string,
    target: string | null,
  ): Promise<CallToolResult | null> {
    const retryAfter = await throttled(this.options.shouldThrottle, {
      kind: 'mcp.tool',
      tool,
      userId: caller.userId,
      clientId: caller.clientId,
      target,
    });
    return retryAfter === null
      ? null
      : refused(new AccessError('rate_limited', undefined, { retryAfter }), this.deps.links);
  }

  /** A refusal as a tool call here would answer it, for a call refused before it runs. */
  refusal(error: AccessError): CallToolResult {
    return refused(error, this.deps.links);
  }

  /**
   * Runs one of the tools for `caller`, as if their assistant had called it
   * here: how a call from another server runs for a person there. Null when
   * this server has no such tool; arguments it refuses answer as any refusal
   * does. Never forwarded to another server.
   */
  async call(
    caller: McpCaller,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<CallToolResult | null> {
    const capability = capabilityNamed(this.deps.registry, tool);
    if (!capability) return null;
    const parsed = capabilitySchema(capability).safeParse(args);
    if (!parsed.success)
      return failure(
        `Invalid arguments: ${parsed.error.issues[0]?.message ?? ''}`,
        'invalid_arguments',
      );
    return runCapability(
      this.deps,
      capability,
      caller,
      parsed.data as Record<string, unknown>,
      signal,
    );
  }

  /**
   * A fetch handler for `/mcp`. Serves the 2026-07-28 protocol and, statelessly,
   * the 2025 revisions that Claude and ChatGPT may still speak.
   */
  handler(): (request: Request, caller: McpCaller) => Promise<Response> {
    const mcp = createMcpHandler(
      ({ authInfo }) => {
        const userId = parseId('user', authInfo?.extra?.userId);
        if (!authInfo || !userId) throw new Error('MCP request without a verified caller');
        const disconnected = authInfo.extra?.disconnected as McpCaller['disconnected'];
        const agentKey = authInfo.extra?.agentKey as McpCaller['agentKey'];
        const maker = authInfo.extra?.maker as McpCaller['maker'];
        return this.server({ userId, clientId: authInfo.clientId, agentKey, disconnected, maker });
      },
      { onerror: (error) => console.error('mcp', error.message) },
    );
    return (request, caller) =>
      mcp.fetch(request, {
        authInfo: {
          token: '',
          clientId: caller.clientId,
          scopes: [],
          extra: {
            userId: caller.userId,
            agentKey: caller.agentKey,
            disconnected: caller.disconnected,
            maker: caller.maker,
          },
        },
      });
  }
}
