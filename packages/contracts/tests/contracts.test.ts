import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vite-plus/test';
import { render, renderContract, typeName } from '../scripts/generate.ts';
import type { MeOut, Operations } from '../src/index.ts';

describe('generated contract types', () => {
  it('match contracts/openapi.json (run `pnpm --filter @embassys/contracts generate`)', async () => {
    const written = await readFile(new URL('../src/openapi.ts', import.meta.url), 'utf8');
    expect(written).toBe(await renderContract());
  });

  it("name the contract's module-qualified schemas after their router", () => {
    expect(typeName('envoy__api__routers__location__AsksOut')).toBe('LocationAsksOut');
    expect(typeName('envoy__api__routers__push_devices__DeviceIn')).toBe('PushDevicesDeviceIn');
    expect(typeName('MeOut')).toBe('MeOut');
  });

  it('write nullable, enumerated and listed values as TypeScript reads them', () => {
    expect(render({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toBe('string | null');
    expect(render({ enum: ['owner', 'requester'] })).toBe('"owner" | "requester"');
    expect(
      render({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] } }),
    ).toBe('(string | number)[]');
    expect(render({ type: 'object', additionalProperties: true })).toBe('Record<string, unknown>');
  });

  it('give each operation its body and answer', () => {
    const me: Operations['GET /v1/me']['response'] = {} as MeOut;
    expect(me).toBeDefined();
  });
});

describe('the package entry', () => {
  it('names every type the contract and Embassy’s routes export', async () => {
    const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');
    const declared = (text: string) =>
      [...text.matchAll(/^export (?:interface|type) (\w+)/gm)]
        .map((m) => m[1]!)
        .sort((a, b) => a.localeCompare(b));
    const listed = (text: string, from: string) =>
      [
        ...(new RegExp(`export type \\{([^}]*)\\} from '${from}'`).exec(text)?.[1] ?? '').matchAll(
          /\w+/g,
        ),
      ]
        .map((m) => m[0])
        .sort((a, b) => a.localeCompare(b));
    const index = await read('../src/index.ts');
    expect(listed(index, './openapi.ts')).toEqual(declared(await read('../src/openapi.ts')));
    expect(listed(index, './embassy.ts')).toEqual(declared(await read('../src/embassy.ts')));
  });
});
