import { describe, expect, test } from 'vite-plus/test';
import { BUILT_IN_NAMES, compileExpression, ExpressionError, type Place } from '../src/index.ts';

/** `expression` run at `place` over `names`. */
function run(expression: string, place: Place, names: Record<string, unknown> = {}) {
  const compiled = compileExpression(expression, place);
  if (!compiled.run) throw new Error(compiled.problem);
  return compiled.run(names);
}

const problem = (expression: string, place: Place) => compileExpression(expression, place).problem;

describe('connector expressions (CEL)', () => {
  test('whole JSON numbers are CEL ints, and come back as numbers', () => {
    expect(run('input.limit + 1', 'with', { input: { limit: 2 } })).toBe(3);
    expect(run('{"ttl": 60, "on": true}', 'with')).toEqual({ ttl: 60, on: true });
    // JSON cannot tell 2.0 from 2, so a number that may be whole is made a double first.
    expect(run('double(input.n) * 1.5', 'with', { input: { n: 2.0 } })).toBe(3);
  });

  test('each place sees only its own names', () => {
    expect(problem('record.from', 'guard')).toMatch(/Unknown variable: record/);
    expect(problem('limits.x', 'map')).toMatch(/Unknown variable: limits/);
    expect(problem('input.x', 'send')).toMatch(/Unknown variable: input/);
    expect(problem('key', 'send')).toBeNull();
    expect(problem('token', 'with')).toMatch(/Unknown variable: token/);
  });

  test('syntax and type errors are found before anything runs', () => {
    expect(problem('input.a +', 'guard')).toMatch(/Unexpected token/);
    expect(problem('undefined_function(1)', 'guard')).not.toBeNull();
    expect(problem("input.x == null ? null : 'en'", 'with')).toMatch(
      /wrap the other branch in dyn\(\)/,
    );
    expect(problem("input.x == null ? null : dyn('en')", 'with')).toBeNull();
  });

  test('macros work over lists of records', () => {
    const names = {
      input: { zone_id: 'z1', urls: ['https://a.example.com/x', 'https://example.com/'] },
    };
    const limits = { zones: [{ value: 'z1', label: 'example.com' }] };
    expect(
      run(
        "limits.zones.exists(z, z.value == input.zone_id && input.urls.all(u, host(u) == z.label || host(u).endsWith('.' + z.label)))",
        'guard',
        { ...names, limits },
      ),
    ).toBe(true);
    expect(
      run('response.results.filter(t, !t.checked).map(t, t.id)', 'items', {
        response: {
          results: [
            { id: 'a', checked: false },
            { id: 'b', checked: true },
          ],
        },
      }),
    ).toEqual(['a']);
  });

  test('the built-in functions', () => {
    expect(BUILT_IN_NAMES).toEqual([
      'lower',
      'join',
      'host',
      'encode',
      'iso',
      'epoch_s',
      'epoch_ms',
      'address',
      'base64url',
      'mime_message',
    ]);
    expect(run("lower('AbC')", 'map')).toBe('abc');
    expect(run("join(['a', 'b'], ', ')", 'map')).toBe('a, b');
    expect(run("host('https://WWW.Example.com:8443/x?y')", 'map')).toBe('www.example.com');
    expect(run("encode('a/b c')", 'map')).toBe('a%2Fb%20c');
    // Seconds (Slack's 1700000000.000100), milliseconds and ISO text are all times.
    expect(run("iso('1700000000.000100')", 'map')).toBe('2023-11-14T22:13:20.000Z');
    expect(run('iso(1700000000123)', 'map')).toBe('2023-11-14T22:13:20.123Z');
    expect(run("iso('2026-11-01T01:00:00+01:00')", 'map')).toBe('2026-11-01T00:00:00.000Z');
    expect(run("epoch_s('2026-11-01T00:00:00Z')", 'with')).toBe(1_793_491_200);
    expect(run("epoch_ms('2026-11-01T00:00:00Z')", 'with')).toBe(1_793_491_200_000);
    expect(run("address('Ann <ann@example.com>')", 'map')).toBe('ann@example.com');
    expect(run("address(' ann@example.com ')", 'map')).toBe('ann@example.com');
    expect(run("base64url('hi?>')", 'map')).toBe('aGk_Pg');
    const raw = run("mime_message('ann@example.com', 'Hello', 'Body')", 'with') as string;
    expect(raw.split('\r\n').slice(0, 2)).toEqual([
      'To: ann@example.com',
      `Subject: =?UTF-8?B?${btoa('Hello')}?=`,
    ]);
  });

  test('a header that would break a raw email is refused', () => {
    expect(() => run("mime_message('a@b.c\\r\\nBcc: x@y.z', 'Hi', 'Body')", 'with')).toThrow(
      ExpressionError,
    );
  });

  test('a failure while running is an ExpressionError naming the expression', () => {
    try {
      run('item.missing', 'map', { item: {} });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ExpressionError);
      expect((error as ExpressionError).expression).toBe('item.missing');
    }
    expect(() => run("iso('not a time')", 'map')).toThrow(/not a time/);
  });

  test('expressions are bounded in size', () => {
    expect(
      problem(Array.from({ length: 300 }, (_, i) => `input.a == ${i}`).join(' || '), 'guard'),
    ).not.toBeNull();
  });

  test('no regular expressions, at most two list macros, and no list longer than the limit', () => {
    expect(problem('response.s.matches("(a+)+$")', 'items')).toMatch(
      /matches\(\) is not available/,
    );
    expect(problem('response.a.map(x, response.a.map(y, response.a.map(z, z)))', 'items')).toMatch(
      /3 list macros; at most 2/,
    );
    expect(problem('response.a.map(x, response.a.filter(y, y == x))', 'items')).toBeNull();
    expect(() =>
      run('response.a.size()', 'items', { response: { a: Array(1001).fill(1) } }),
    ).toThrow(/more than 1000/);
  });
});
