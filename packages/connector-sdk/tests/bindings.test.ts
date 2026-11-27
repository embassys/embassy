/** Binding options read through their schema, typed by the option (`RunContext.binding`). */
import { describe, expect, expectTypeOf, test } from 'vite-plus/test';
import {
  bindingOf,
  CALENDARS,
  choiceBinding,
  declaredRefusal,
  listBinding,
  SEND_UPDATES,
} from '../src/index.ts';
import { testContext } from '../src/testing.ts';

describe('a binding option', () => {
  test('is typed by what it declares', () => {
    const context = testContext({ settings: {}, bindings: { calendars: ['work'] } });
    expectTypeOf(context.binding(CALENDARS)).toEqualTypeOf<string[]>();
    expectTypeOf(context.binding(SEND_UPDATES)).toEqualTypeOf<'none' | 'all'>();
    expect(context.binding(CALENDARS)).toEqual(['work']);
    expect(context.binding(SEND_UPDATES)).toBe('none');
  });

  test('reads a value its schema refuses, or none, as its default', () => {
    const tone = choiceBinding({ name: 'tone', choices: ['plain', 'warm'], default: 'plain' });
    expect(bindingOf({ tone: 'warm' }, tone)).toBe('warm');
    expect(bindingOf({ tone: 'loud' }, tone)).toBe('plain');
    expect(bindingOf(undefined, tone)).toBe('plain');
    const folders = listBinding({
      name: 'folders',
      max: 2,
      default: ['inbox'],
      invalid: declaredRefusal('folder_invalid'),
    });
    expect(bindingOf({ folders: ['a', 'b'] }, folders)).toEqual(['a', 'b']);
    for (const bad of [[], ['a', 'b', 'c'], [''], 'a', [1]])
      expect(bindingOf({ folders: bad }, folders)).toEqual(['inbox']);
  });

  test('keeps the shape the core and the client API read', () => {
    expect(CALENDARS).toMatchObject({
      name: 'calendars',
      type: 'list',
      max: 1,
      default: ['primary'],
    });
    expect(SEND_UPDATES).toMatchObject({
      name: 'send_updates',
      type: 'choice',
      choices: ['none', 'all'],
      default: 'none',
    });
  });
});
