/**
 * What a connector's own tests use (`@embassys/connector-sdk/testing`):
 * `testContext`, the context a run gets, over a fetch the test answers; and
 * `connectorContract`, the checks every connector must pass, as a test suite.
 */
import { describe, expect, test } from 'vite-plus/test';
import type {
  AccountIdentity,
  Capability,
  ConnectorDefinition,
  DeviceAsker,
  DeviceRunContext,
  ResolvedUpload,
  RunContext,
} from './connector.ts';
import { bindingOf } from './bindings.ts';
import { connectorHttp, type Fetch, type MapError } from './http.ts';
import { ConnectorRegistry } from './registry.ts';
import type { WindowDays } from './windows.ts';

export interface TestContextOptions<Settings> {
  settings: Settings;
  /** Answers the provider's calls; left out, every call fails as the test's mistake. */
  fetch?: Fetch;
  /** The connector under test, whose `mapError` reads failed answers. */
  connector?: Pick<ConnectorDefinition<Settings>, 'mapError'>;
  /** How failed answers read, when no `connector` is given. */
  mapError?: MapError;
  /** Defaults to subject `test-account`, label `owner@example.com`. */
  account?: AccountIdentity;
  /** The access token `http` sends; defaults to `test-token`. */
  accessToken?: string;
  /** The run's clock; defaults to the real time. */
  now?: Date | (() => Date);
  bindings?: Record<string, unknown>;
  signal?: AbortSignal;
  /** The days the read keeps to, as the core gives the owner's search window (D249). */
  window?: WindowDays | null;
  /** Staged attachment uploads resolved for a write run (D259). */
  uploads?: readonly ResolvedUpload[];
}

const noNetwork: Fetch = (input) =>
  Promise.reject(
    new Error(
      `the test did not expect a call to ${input instanceof Request ? input.url : String(input)}`,
    ),
  );

/**
 * The context a capability's `run` gets from the core, for a connector's own
 * tests: `http` is the same client the core gives, within the same limits,
 * over `fetch`. With `device`, a device connector's context.
 */
export function testContext<Settings>(
  options: TestContextOptions<Settings> & { device: DeviceAsker },
): DeviceRunContext<Settings>;
export function testContext<Settings>(options: TestContextOptions<Settings>): RunContext<Settings>;
export function testContext<Settings>(
  options: TestContextOptions<Settings> & { device?: DeviceAsker },
): RunContext<Settings> {
  const fetch = options.fetch ?? noNetwork;
  const token = options.accessToken ?? 'test-token';
  const now = options.now;
  return {
    settings: options.settings,
    account: options.account ?? { subject: 'test-account', label: 'owner@example.com' },
    accessToken: async () => token,
    http: connectorHttp({
      fetch,
      token: async () => token,
      mapError: options.connector?.mapError ?? options.mapError,
      signal: options.signal,
    }),
    fetch,
    now: typeof now === 'function' ? now : now ? () => now : () => new Date(),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.bindings ? { bindings: options.bindings } : {}),
    binding: (option) => bindingOf(options.bindings, option),
    ...(options.device ? { device: options.device } : {}),
    ...(options.window ? { window: options.window } : {}),
    ...(options.uploads ? { uploads: options.uploads } : {}),
  };
}

/** One run of a capability for `connectorContract`. */
export interface CapabilityFixture {
  /** A name for the test; defaults to the capability's ID. */
  name?: string;
  /** The input as an assistant gives it, before the capability's schema fills in defaults. */
  input: Record<string, unknown>;
  /** Answers the provider's calls for this run, and for following and opening its records. */
  fetch?: Fetch;
  /** For a device connector: the device that answers. */
  device?: DeviceAsker;
  /** The owner's choices (`Capability.bindings`); defaults to each option's default. */
  bindings?: Record<string, unknown>;
}

export interface ConnectorFixtures<Settings> {
  settings: Settings;
  account?: AccountIdentity;
  /** The runs' clock, so time windows are fixed. */
  now?: Date;
  /** Runs by capability ID; a capability without one is listed as a test to write. */
  capabilities: Record<string, CapabilityFixture | CapabilityFixture[]>;
}

function defaults(capability: Capability<unknown>): Record<string, unknown> {
  return Object.fromEntries((capability.bindings ?? []).map((o) => [o.name, o.default]));
}

function recordsOf(capability: Capability<unknown>, output: unknown): Record<string, unknown>[] {
  if (!capability.list) return [];
  const value = (output as Record<string, unknown>)[capability.list.records];
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

function without(record: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !fields.includes(k)));
}

/**
 * The checks every connector must pass, as a test suite: it registers (its
 * settings, kinds and every field reference: list records, cursor and page
 * size, `keep.opens` and the approval rule's fields, against the schemas),
 * and each fixture's run returns an output its schema takes, whose records
 * carry only fields of its kind's record and have an `id` when it keeps
 * them. A kept read's `recall` returns the same records by ID, and a record
 * opened in full (`keep.details.open`) is the listed one with more.
 */
export function connectorContract<Settings>(
  definition: ConnectorDefinition<Settings, any>,
  fixtures: ConnectorFixtures<Settings>,
): void {
  const connector = definition as ConnectorDefinition<Settings>;
  describe(`connector ${connector.id}`, () => {
    test('registers: settings, kinds and field references hold', () => {
      const registry = new ConnectorRegistry().add(connector, fixtures.settings);
      expect(registry.get(connector.id)).toBeDefined();
      for (const kind of connector.kinds) expect(registry.kind(kind)).toBeDefined();
    });

    for (const capability of connector.capabilities as Capability<Settings>[]) {
      const given = fixtures.capabilities[capability.id];
      const runs = given === undefined ? [] : Array.isArray(given) ? given : [given];
      if (!runs.length) {
        test.todo(`${capability.id}: a fixture to run it`);
        continue;
      }
      for (const fixture of runs) {
        const context = () =>
          testContext({
            settings: fixtures.settings,
            connector,
            ...(fixture.fetch ? { fetch: fixture.fetch } : {}),
            ...(fixtures.account ? { account: fixtures.account } : {}),
            ...(fixtures.now ? { now: fixtures.now } : {}),
            bindings: fixture.bindings ?? defaults(capability as Capability<unknown>),
            ...(fixture.device ? { device: fixture.device } : {}),
          });
        const name = fixture.name ?? capability.id;

        test(`${name}: the output matches its schema and kind`, async () => {
          const input = capability.input.parse(fixture.input);
          const output = await capability.run(context(), input);
          const parsed = capability.output.safeParse(output);
          expect(parsed.success, parsed.error?.message).toBe(true);
          const records = recordsOf(capability as Capability<unknown>, output);
          const registry = new ConnectorRegistry().add(connector, fixtures.settings);
          const kind = registry.kind(capability.kind)!;
          const fields = Object.keys(kind.record.shape);
          for (const record of records)
            for (const field of Object.keys(record))
              expect(fields, `${field} is a field of a ${kind.id} record`).toContain(field);
          if (capability.keep)
            for (const record of records)
              expect(typeof record.id, 'a kept record has an id').toBe('string');
        });

        const keep = capability.keep;
        if (keep && capability.list) {
          test(`${name}: recall reads the same records again by ID`, async () => {
            const input = capability.input.parse(fixture.input);
            const output = (await capability.run(context(), input)) as Record<string, unknown>;
            const records = recordsOf(capability as Capability<unknown>, output);
            const ids = records.map((r) => String(r.id));
            const full = records.filter((r) => keep.full?.(r) ?? true).map((r) => String(r.id));
            const again = await keep.recall(context(), input, { ids, full });
            expect(capability.output.safeParse(again).success).toBe(true);
            const cursor = capability.list!.cursor?.output;
            const same = (value: Record<string, unknown>) =>
              cursor ? without(value, [cursor]) : value;
            expect(same(again)).toEqual(same(output));
          });
        }
        if (keep?.details && capability.list) {
          test(`${name}: a listed record opens in full as the same record`, async () => {
            const input = capability.input.parse(fixture.input);
            const output = await capability.run(context(), input);
            const record = recordsOf(capability as Capability<unknown>, output)[0];
            if (!record) return;
            const opened = await keep.details!.open(context(), input, String(record.id));
            expect(without(opened, keep.details!.fields)).toEqual(
              without(record, keep.details!.fields),
            );
          });
        }
      }
    }
  });
}

/** A JSON answer, for a test's fetch. */
export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
