/**
 * Custom actions (D208): the tools of connectors people defined in a
 * connector file, other than official ones, are not tools of their own.
 * Assistants find them with `find_actions`, read one's inputs with
 * `get_action` and run it with `run_action`, which goes through the same
 * permissions, confirmation and results as every other tool (`capability.ts`).
 *
 * Only actions the caller may use are found or run: approved ones, and the
 * caller's own connectors that are not approved yet. Any other action answers
 * as one that does not exist. In this version an action runs only on the
 * caller's own accounts: it takes no `target`.
 */
import type { Capability } from '@embassys/connector-sdk';
import * as z from 'zod';
import { failure } from '../results.ts';
import { capabilitySchema, capabilityTool } from './capability.ts';
import { defineTool, type McpCaller, type Tool } from './tool.ts';

/** One action an assistant can find: a custom connector's capability, with its connector and version. */
export interface CustomAction {
  capability: Capability<unknown>;
  connector: { id: string; title: string };
  /** `approved` for everyone on the server; `private` for its developer alone; `testing` for one of the testers they invited. */
  tier: 'private' | 'approved' | 'testing';
  /** The connector version it is: `run_action` refuses a call made for another. */
  version: string;
}

/** What the MCP server is told of custom actions. */
export interface CustomActions {
  /** The capabilities that are not tools of their own. */
  hidden: ReadonlySet<string>;
  /**
   * Every custom capability, official ones too: each runs only on its caller's
   * own accounts in this version, so a tool of its own refuses `target`.
   */
  ownOnly: ReadonlySet<string>;
  /** The actions `userId` may find and run. */
  findable(userId: string): CustomAction[];
  /** The connectors `userId` has an account of, connected. */
  connected(userId: string): Promise<ReadonlySet<string>>;
  /** Where `userId` connects an account of a connector. */
  connectUrl(connectorId: string): string;
}

/** The most actions one `find_actions` returns. */
export const MAX_FOUND = 10;

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

/** How well an action matches the words: each word found in its title counts most, then its connector, then its description. */
function score(action: CustomAction, query: string[]): number {
  if (!query.length) return 1;
  const title = words(action.capability.title);
  const connector = words(`${action.connector.title} ${action.connector.id}`);
  const rest = words(
    `${action.capability.description} ${action.capability.kind} ${action.capability.id}`,
  );
  // A word matches one it starts, or one that starts it ("tasks" finds "task").
  const matches = (list: string[], word: string) =>
    list.some((w) => w.startsWith(word) || (w.length >= 3 && word.startsWith(w)));
  let total = 0;
  for (const word of query) {
    if (matches(title, word)) total += 3;
    else if (matches(connector, word)) total += 2;
    else if (matches(rest, word)) total += 1;
  }
  return total;
}

/** An action as `find_actions` lists it. */
function summary(action: CustomAction, connected: ReadonlySet<string>, connectUrl: string) {
  const isConnected = connected.has(action.connector.id);
  return {
    action: action.capability.id,
    title: action.capability.title,
    description: action.capability.description,
    kind: action.capability.kind,
    effect: action.capability.effect,
    connector: action.connector.title,
    tier: action.tier,
    version: action.version,
    connect_needed: !isConnected,
    ...(isConnected ? {} : { connect_url: connectUrl }),
  };
}

const result = (text: string, output: Record<string, unknown>) => ({
  content: [
    { type: 'text' as const, text },
    { type: 'text' as const, text: JSON.stringify(output) },
  ],
  structuredContent: output,
});

/** The action `name` for `caller`, or null when it does not exist for them. */
function actionFor(actions: CustomActions, caller: McpCaller, name: string): CustomAction | null {
  return actions.findable(caller.userId).find((a) => a.capability.id === name) ?? null;
}

const unknownAction = (name: string) =>
  failure(`No action ${name} on this server. Use find_actions to find one.`, 'action_not_found');

const actionName = z
  .string()
  .min(3)
  .max(200)
  .describe('The action, as find_actions lists it, such as @acme/slack.read_messages.');

export function actionTools(actions: CustomActions): Tool[] {
  const findActions = defineTool({
    name: 'find_actions',
    title: 'Find actions',
    description:
      'Find actions on services without a tool of their own, such as a service the user or ' +
      'their company added. Search by words (what to do, the service) and filter by kind or ' +
      'effect. Returns up to 10 actions, best first, each with its action id, effect and ' +
      'whether the user must connect an account first (connect_needed, with connect_url). ' +
      'Then call get_action for its inputs, and run_action to run it.',
    schema: z.object({
      query: z
        .string()
        .max(200)
        .optional()
        .describe('Words: what to do, or the service, such as "slack messages".'),
      kind: z.string().max(64).optional().describe('Only actions on this kind of data.'),
      effect: z
        .enum(['read', 'write'])
        .optional()
        .describe('Only actions that read, or only ones that write.'),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handle({ caller }, args) {
      const query = words(args.query ?? '');
      const connected = await actions.connected(caller.userId);
      const found = actions
        .findable(caller.userId)
        .filter(
          (a) =>
            (!args.kind || a.capability.kind === args.kind) &&
            (!args.effect || a.capability.effect === args.effect),
        )
        .map((a) => ({ a, score: score(a, query) }))
        .filter((m) => m.score > 0)
        // Connected first, then approved before the caller's own private ones, then the best match.
        .sort(
          (x, y) =>
            Number(connected.has(y.a.connector.id)) - Number(connected.has(x.a.connector.id)) ||
            Number(x.a.tier !== 'approved') - Number(y.a.tier !== 'approved') ||
            y.score - x.score ||
            x.a.capability.id.localeCompare(y.a.capability.id),
        )
        .slice(0, MAX_FOUND)
        .map((m) => summary(m.a, connected, actions.connectUrl(m.a.connector.id)));
      return result(
        found.length
          ? `${found.length} found. Call get_action for an action's inputs.`
          : 'None found. Try other words, or fewer filters.',
        { actions: found },
      );
    },
  });

  const getAction = defineTool({
    name: 'get_action',
    title: 'Get an action',
    description:
      "An action's description, its inputs as JSON Schema and its version. Pass the version to " +
      'run_action, which refuses a call made for another version.',
    schema: z.object({ action: actionName }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handle({ caller }, args) {
      const action = actionFor(actions, caller, args.action);
      if (!action) return unknownAction(args.action);
      const { capability } = action;
      const connected = await actions.connected(caller.userId);
      const output = {
        ...summary(action, connected, actions.connectUrl(action.connector.id)),
        description: `${capability.description} Runs on the user's own accounts.`,
        input_schema: z.toJSONSchema(capability.input, { io: 'input', unrepresentable: 'any' }),
      };
      return result(`${capability.title}, version ${action.version}.`, output);
    },
  });

  const runAction = defineTool({
    name: 'run_action',
    title: 'Run an action',
    description:
      'Run an action found with find_actions, with inputs matching its input_schema from ' +
      "get_action and the version get_action gave. It runs on the user's own accounts, under " +
      'their permission, as other tools do: a write may wait for them to confirm it.',
    schema: z.object({
      action: actionName,
      version: z.string().max(100).optional().describe('The version get_action gave.'),
      input: z.record(z.string(), z.unknown()).default({}).describe("The action's inputs."),
      account: z
        .string()
        .min(1)
        .max(320)
        .optional()
        .describe("Which of the user's accounts to act from, when asked."),
      purpose: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .optional()
        .describe('One sentence saying why the user wants this.'),
      request_id: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe('request_id from an earlier waiting answer, to follow it.'),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    async handle(ctx, args) {
      const action = actionFor(actions, ctx.caller, args.action);
      if (!action) return unknownAction(args.action);
      if (args.version !== undefined && args.version !== action.version)
        return result(
          `The action changed to version ${action.version}: read its inputs again with get_action.`,
          {
            status: 'action_changed',
            action: action.capability.id,
            version: action.version,
            input_schema: z.toJSONSchema(action.capability.input, {
              io: 'input',
              unrepresentable: 'any',
            }),
          },
        );
      const { capability } = action;
      if ('target' in args.input)
        return failure(
          "invalid_input: target: a custom action runs only on the user's own accounts",
          'invalid_input',
        );
      const call = {
        ...args.input,
        ...(args.account !== undefined && capability.effect === 'write'
          ? { account: args.account }
          : {}),
        ...(args.purpose !== undefined ? { purpose: args.purpose } : {}),
        ...(args.request_id !== undefined ? { request_id: args.request_id } : {}),
      };
      // The same arguments the action's own tool would take, checked the same way; never a target.
      const parsed = capabilitySchema(capability).omit({ target: true }).safeParse(call);
      if (!parsed.success)
        return failure(
          `invalid_input: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`,
          'invalid_input',
        );
      return capabilityTool(capability).handle(ctx, parsed.data);
    },
  });

  return [findActions, getAction, runAction] as Tool[];
}
