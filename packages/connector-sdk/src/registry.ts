import * as z from 'zod';
import type { Capability, ConnectorDefinition } from './connector.ts';
import { standardKinds, type Kind, type RecordParts } from './kinds.ts';

/** A connector together with the settings this server configured for it. */
export interface ConfiguredConnector<Settings = unknown> {
  definition: ConnectorDefinition<Settings>;
  settings: Settings;
  /**
   * Whether a deployment's credential broker holds its accounts' credentials
   * (`ConnectorRegistry.brokered`): it then has no settings of its own, and
   * its OAuth flow is never called.
   */
  brokered?: boolean;
}

/**
 * The connector as it serves these settings: without the capabilities whose
 * `offered` says no, or, with no settings, without any that has `offered`.
 * The same definition when it leaves none out.
 */
function servedWith<Settings>(
  definition: ConnectorDefinition<Settings>,
  settings: Settings | undefined,
): ConnectorDefinition<Settings> {
  const served = definition.capabilities.filter(
    (capability) => !capability.offered || (settings !== undefined && capability.offered(settings)),
  );
  return served.length === definition.capabilities.length
    ? definition
    : { ...definition, capabilities: served };
}

/** A schema without what wraps it: optional, nullable, a default, readonly. */
function bare(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    const def = current._zod.def as { innerType?: z.ZodType };
    if (!def.innerType) return current;
    current = def.innerType;
  }
}

function shapeOf(schema: z.ZodType): Record<string, z.ZodType> {
  return schema instanceof z.ZodObject ? (schema.shape as Record<string, z.ZodType>) : {};
}

/**
 * Why a capability's field references do not hold, checked against its
 * schemas: its list's records, cursor and page size, the field `keep.opens`,
 * its approval rule's fields and its kind. Empty when they all hold.
 */
export function capabilityProblems(
  capability: Capability<unknown>,
  kinds: ReadonlyMap<string, Kind>,
  connectorKinds?: readonly string[],
): string[] {
  const problems: string[] = [];
  const input = shapeOf(capability.input);
  const output = shapeOf(capability.output);
  const needInput = (field: string | undefined, what: string) => {
    if (field !== undefined && !(field in input)) problems.push(`${what} ${field} is not an input`);
  };
  const needOutput = (field: string | undefined, what: string) => {
    if (field !== undefined && !(field in output))
      problems.push(`${what} ${field} is not an output`);
  };
  if (!kinds.has(capability.kind)) problems.push(`kind ${capability.kind} is not registered`);
  else if (connectorKinds && !connectorKinds.includes(capability.kind))
    problems.push(`kind ${capability.kind} is not one of its connector's kinds`);
  const list = capability.list;
  if (list) {
    const records = output[list.records];
    if (!records) problems.push(`list.records ${list.records} is not an output`);
    else {
      const array = bare(records);
      if (!(array instanceof z.ZodArray))
        problems.push(`list.records ${list.records} is not an array`);
      else if (typeof list.orderBy === 'string') {
        const element = bare(array.element as z.ZodType);
        if (element instanceof z.ZodObject && !(list.orderBy in element.shape))
          problems.push(`list.orderBy ${list.orderBy} is not a record field`);
      }
    }
    needInput(list.cursor?.input, 'list.cursor.input');
    needOutput(list.cursor?.output, 'list.cursor.output');
    needInput(list.pageSize, 'list.pageSize');
  }
  if (capability.keep) {
    if (!list) problems.push('keep needs list');
    needInput(capability.keep.opens, 'keep.opens');
    if (capability.keep.opens !== undefined && !capability.keep.details)
      problems.push('keep.opens needs keep.details');
    if (capability.keep.files && !capability.keep.details)
      problems.push('keep.files needs keep.details');
  }
  const rule = capability.approval.rule;
  switch (rule.match) {
    case 'exact':
      for (const field of rule.ignore ?? []) needInput(field, 'approval.rule.ignore');
      break;
    case 'window':
      needInput(rule.from, 'approval.rule.from');
      needInput(rule.to, 'approval.rule.to');
      needInput(rule.titles, 'approval.rule.titles');
      break;
    case 'recipients':
      needInput(rule.to, 'approval.rule.to');
      break;
    case 'event_window':
      needInput(rule.from, 'approval.rule.from');
      needInput(rule.to, 'approval.rule.to');
      break;
  }
  return problems;
}

/** A schema as JSON Schema, for comparing two connectors' contracts; never throws. */
function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): unknown {
  try {
    return z.toJSONSchema(schema, { io, unrepresentable: 'any' });
  } catch {
    return schema;
  }
}

/**
 * What every connector serving a capability ID must agree on: the tool, the
 * kind, the effect, the input and output, how records list and page, what an
 * approval covers and whether a share link reads it. Prose (title,
 * description) and what one connector does (`run`, `keep`, `bindings`) may differ.
 */
function contractOf(capability: Capability<unknown>): string {
  const list = capability.list;
  return JSON.stringify({
    toolName: capability.toolName,
    kind: capability.kind,
    effect: capability.effect,
    input: jsonSchema(capability.input, 'input'),
    output: jsonSchema(capability.output, 'output'),
    list: list
      ? {
          records: list.records,
          orderBy: typeof list.orderBy === 'string' ? list.orderBy : Boolean(list.orderBy),
          descending: list.descending ?? false,
          cursor: list.cursor ?? null,
          pageSize: list.pageSize ?? null,
        }
      : null,
    rule: capability.approval.rule,
    shareable: capability.shareable ?? true,
  });
}

function sameContract(a: Capability<unknown>, b: Capability<unknown>): boolean {
  if (a === b) return true;
  return contractOf(a) === contractOf(b);
}

/**
 * The connectors this server offers. Built from the server's settings; a
 * connector can be offered before its settings exist.
 *
 * Adding one checks it against the others: the kinds it names are the SDK's
 * own or ones a connector defines (`defineKind`), a kind is defined once, its
 * capabilities' field references hold against their schemas, and a
 * capability ID another connector already serves has the same contract.
 */
export class ConnectorRegistry {
  private readonly byId = new Map<string, ConfiguredConnector>();
  private readonly unconfigured = new Map<string, ConnectorDefinition<unknown>>();
  private readonly knownKinds = new Map<string, Kind>(standardKinds.map((k) => [k.id, k]));
  /** Every capability ID with one definition of each, made once per change. */
  private capabilityMap: Map<string, Capability<unknown>> | null = null;

  /** Validates `rawSettings` against the connector's schema and adds it. */
  add<Settings>(definition: ConnectorDefinition<Settings>, rawSettings: unknown): this {
    const parsed = definition.settings.safeParse(rawSettings);
    this.check(definition as ConnectorDefinition<unknown>);
    if (!parsed.success) {
      throw new Error(
        `connector ${definition.id} is misconfigured: ${parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; ')}`,
      );
    }
    this.admit(definition as ConnectorDefinition<unknown>);
    this.byId.set(definition.id, {
      definition: servedWith(definition, parsed.data),
      settings: parsed.data,
    } as ConfiguredConnector);
    return this;
  }

  /**
   * Adds a connector whose accounts' credentials a deployment's credential
   * broker holds: connecting, signing calls, refreshing and revoking go
   * through the broker, so it needs no settings of its own (its runs get
   * `undefined`) and its own OAuth flow is never called.
   */
  brokered<Settings>(definition: ConnectorDefinition<Settings>): this {
    this.check(definition as ConnectorDefinition<unknown>);
    this.admit(definition as ConnectorDefinition<unknown>);
    this.byId.set(definition.id, {
      definition: servedWith(definition, undefined),
      settings: undefined,
      brokered: true,
    } as ConfiguredConnector);
    return this;
  }

  /**
   * Offers a connector whose settings are not set yet: its tools are listed,
   * and calls refuse with `not_connected` because nobody can connect it.
   */
  offer<Settings>(definition: ConnectorDefinition<Settings>): this {
    this.check(definition as ConnectorDefinition<unknown>);
    this.admit(definition as ConnectorDefinition<unknown>);
    this.unconfigured.set(
      definition.id,
      servedWith(definition as ConnectorDefinition<unknown>, undefined),
    );
    return this;
  }

  /** Refuses a connector that does not fit with those already here; changes nothing. */
  private check(definition: ConnectorDefinition<unknown>): void {
    if (this.byId.has(definition.id) || this.unconfigured.has(definition.id))
      throw new Error(`connector ${definition.id} is already registered`);
    const kinds = new Map(this.knownKinds);
    for (const kind of definition.defines ?? []) {
      const known = kinds.get(kind.id);
      if (known && known !== kind)
        throw new Error(
          `connector ${definition.id} defines kind ${kind.id}, which is already defined`,
        );
      kinds.set(kind.id, kind);
    }
    for (const kind of definition.kinds)
      if (!kinds.has(kind))
        throw new Error(`connector ${definition.id} names kind ${kind}, which is not defined`);
    const capabilities = this.capabilities();
    const seen = new Set<string>();
    for (const capability of definition.capabilities as Capability<unknown>[]) {
      if (seen.has(capability.id))
        throw new Error(`connector ${definition.id} serves ${capability.id} twice`);
      seen.add(capability.id);
      const problems = capabilityProblems(capability, kinds, definition.kinds);
      if (problems.length)
        throw new Error(`connector ${definition.id}, ${capability.id}: ${problems.join('; ')}`);
      const other = capabilities.get(capability.id);
      if (other && !sameContract(other, capability))
        throw new Error(
          `connector ${definition.id} serves ${capability.id} with another contract than the connector already serving it`,
        );
      // One tool name serves one capability ID.
      for (const existing of capabilities.values())
        if (existing.toolName === capability.toolName && existing.id !== capability.id)
          throw new Error(
            `connector ${definition.id}: tool ${capability.toolName} already serves ${existing.id}`,
          );
    }
  }

  private admit(definition: ConnectorDefinition<unknown>): void {
    for (const kind of definition.defines ?? []) this.knownKinds.set(kind.id, kind);
    this.capabilityMap = null;
  }

  /** A configured connector; undefined for one that is only offered. */
  get(id: string): ConfiguredConnector | undefined {
    return this.byId.get(id);
  }

  all(): ConfiguredConnector[] {
    return [...this.byId.values()];
  }

  /** Every connector's definition, configured or only offered. */
  definitions(): ConnectorDefinition<unknown>[] {
    return [...this.all().map((c) => c.definition), ...this.unconfigured.values()];
  }

  /**
   * Every capability ID offered by at least one connector, with one definition
   * of each (the first registered). Made once, and again only after a change.
   */
  capabilities(): ReadonlyMap<string, Capability<unknown>> {
    if (this.capabilityMap) return this.capabilityMap;
    const found = new Map<string, Capability<unknown>>();
    for (const definition of this.definitions()) {
      for (const capability of definition.capabilities) {
        if (!found.has(capability.id)) found.set(capability.id, capability as Capability<unknown>);
      }
    }
    this.capabilityMap = found;
    return found;
  }

  /** The connectors serving a capability. */
  serving(capabilityId: string): ConfiguredConnector[] {
    return this.all().filter(({ definition }) =>
      definition.capabilities.some((c) => c.id === capabilityId),
    );
  }

  /** A kind of data by its ID: the SDK's own, or one a registered connector defines. */
  kind(id: string): Kind | undefined {
    return this.knownKinds.get(id);
  }

  /** Every kind of data this registry knows. */
  kinds(): Kind[] {
    return [...this.knownKinds.values()];
  }

  /** The parts of a kind's records an owner can leave out; none for a kind it does not know. */
  parts(kindId: string): RecordParts {
    return this.knownKinds.get(kindId)?.parts ?? {};
  }
}
