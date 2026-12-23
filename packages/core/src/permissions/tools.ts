/**
 * Tools (D263): what a person lets their own agents do with each of their
 * accounts. A tool is one capability, such as `Send email`; a read whose
 * input can ask for more of each record (`Capability.detail`, a calendar's
 * event titles) is two, the plain read (`See busy times`) and the detailed
 * one (`Read event details`), whose ID adds `:details`.
 *
 * Each tool on each account is Allowed, Ask each time or Blocked: an
 * agent's own setting, else the person's setting for all their agents (the
 * connector's page), else the built-in default, Ask each time (D289).
 */
import type { Capability } from '@embassys/connector-sdk';
import type { AssistantState, Id, ToolSetting } from '@embassys/storage';

/** What a detailed read's tool ID adds to its capability's. */
export const DETAILS = ':details';

export interface Tool {
  /** The capability's ID, with `:details` for its detailed read. */
  id: string;
  capability: string;
  kind: string;
  effect: 'read' | 'write';
  /** Its name on the person's pages, such as `Read emails`. */
  label: string;
}

type Described = Pick<Capability<unknown>, 'id' | 'kind' | 'effect' | 'title' | 'label' | 'detail'>;

/** A capability's tools: itself, and its detailed read when it has one. */
export function toolsOf(capability: Described): Tool[] {
  const base = { capability: capability.id, kind: capability.kind, effect: capability.effect };
  const tools: Tool[] = [
    { ...base, id: capability.id, label: capability.label ?? capability.title },
  ];
  if (capability.detail)
    tools.push({ ...base, id: capability.id + DETAILS, label: capability.detail.label });
  return tools;
}

/**
 * The tool a call of this capability with these inputs is: its detailed
 * read unless the input says plainly that it does not ask for more (as a
 * permission's terms read it, titles unless `show_titles` is false).
 */
export function toolFor(capability: Described, input: Record<string, unknown>): Tool {
  const [plain, details] = toolsOf(capability);
  return details && input[capability.detail!.input] !== false ? details : plain!;
}

/** The built-in default (D289): every tool asks until the person allows it. */
export const BUILT_IN: AssistantState = 'ask';

/**
 * The built-in default before D289: Allowed for a read, Ask each time for a
 * write. Settings made then are read against it: the carry-over of D263, and
 * an app from before D289, which sends null for it.
 */
export function before(effect: 'read' | 'write'): AssistantState {
  return effect === 'write' ? 'ask' : 'allowed';
}

/**
 * What the person set for all their agents on one tool on one account, or
 * the built-in default.
 */
export function defaultOf(
  settings: readonly ToolSetting[],
  connectionId: Id<'connection'>,
  tool: Pick<Tool, 'id' | 'effect'>,
): AssistantState {
  return (
    settings.find(
      (s) => s.clientId === null && s.connectionId === connectionId && s.tool === tool.id,
    )?.state ?? BUILT_IN
  );
}

/**
 * What one agent may do with one tool on one account: its own setting,
 * else the person's for all their agents, else the built-in default.
 */
export function stateOf(
  settings: readonly ToolSetting[],
  clientId: string,
  connectionId: Id<'connection'>,
  tool: Pick<Tool, 'id' | 'effect'>,
): AssistantState {
  return (
    settings.find(
      (s) => s.clientId === clientId && s.connectionId === connectionId && s.tool === tool.id,
    )?.state ?? defaultOf(settings, connectionId, tool)
  );
}
