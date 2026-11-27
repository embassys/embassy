import { describe, expect, test } from 'vite-plus/test';
import * as z from 'zod';
import { idSchema, isId, parseId, type Id } from '../src/index.ts';

describe('IDs by kind', () => {
  test('a row of the server’s own is named by a UUID, a person by a short name', () => {
    const uuid = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
    expect(parseId('permission', uuid)).toBe(uuid);
    expect(parseId('connection', uuid.toUpperCase())).toBe(uuid.toUpperCase());
    expect(parseId('user', 'yS9_zq-1')).toBe('yS9_zq-1');
    expect(parseId('user', uuid)).toBe(uuid);
  });

  test('anything else names nothing', () => {
    for (const raw of [
      '',
      'nope',
      '1234',
      `${'0'.repeat(8)}-0000`,
      ' 0192f3a4-5b6c-7d8e-9f01-23456789abcd',
      42,
      null,
      undefined,
      {},
    ])
      expect(parseId('permission', raw)).toBeNull();
    expect(parseId('user', 'a b')).toBeNull();
    expect(parseId('user', 'x'.repeat(129))).toBeNull();
    expect(isId('execution', 'not-an-id')).toBe(false);
  });

  test('either of several kinds, for an address that names either', () => {
    const uuid = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
    const review: Id<'execution' | 'action'> | null = parseId(['execution', 'action'], uuid);
    expect(review).toBe(uuid);
    expect(parseId(['execution', 'action'], 'nope')).toBeNull();
  });

  test('a schema refuses what parseId refuses', () => {
    const schema = z.object({ grant_id: idSchema('permission') });
    expect(schema.safeParse({ grant_id: 'nope' }).success).toBe(false);
    const parsed = schema.parse({ grant_id: '0192f3a4-5b6c-7d8e-9f01-23456789abcd' });
    const id: Id<'permission'> = parsed.grant_id;
    expect(id).toBe('0192f3a4-5b6c-7d8e-9f01-23456789abcd');
  });

  test('one kind is not another, nor is plain text one', () => {
    const permission = parseId('permission', '0192f3a4-5b6c-7d8e-9f01-23456789abcd')!;
    const takesConnection = (id: Id<'connection'>) => id;
    // @ts-expect-error a permission's ID is not a connection's
    takesConnection(permission);
    // @ts-expect-error text from outside is no ID until it is parsed
    takesConnection('0192f3a4-5b6c-7d8e-9f01-23456789abcd');
  });
});
