/**
 * What one approval covers, rule by rule (`RuleEngine`): how each kind reads a
 * call, which calls an approval covers, and what a request previews with.
 */
import type { ApprovalRule } from '@embassys/connector-sdk';
import type { Permission } from '@embassys/storage';
import { describe, expect, test } from 'vite-plus/test';
import { callTerms, covers, requestInput, RULES } from '../../src/index.ts';

const range = { from: '2026-10-18T00:00:00.000Z', to: '2026-10-19T00:00:00.000Z' };

describe('approval rules', () => {
  const at = new Date('2026-10-17T12:00:00Z');
  const approved = (terms: Record<string, unknown>) => ({ terms }) as Permission;
  const rule = (r: ApprovalRule) => ({ id: 'x', approval: { rule: r, asks: '', purpose: '' } });

  test('window: the call must fall inside the approved range; open ends resolve', async () => {
    const r: ApprovalRule = { match: 'window', from: 'from', to: 'to', maxDays: 30 };
    const asked = await callTerms(rule(r), {}, at);
    expect(asked.terms).toEqual({ scope: { from: null, to: null } });
    expect(asked.input).toEqual({
      from: '2026-10-17T12:00:00.000Z',
      to: '2026-11-16T12:00:00.000Z',
    });
    const scope = approved({ scope: { from: '2026-10-18T00:00:00.000Z', to: null } });
    expect(covers(r, scope, await callTerms(rule(r), { from: '2026-10-20T00:00:00Z' }, at))).toBe(
      true,
    );
    expect(covers(r, scope, await callTerms(rule(r), {}, at))).toBe(false);
    expect(covers(r, approved({ scope: { from: null, to: null } }), asked)).toBe(true);
    await expect(
      callTerms(rule(r), { from: '2026-10-19T00:00:00Z', to: '2026-10-18T00:00:00Z' }, at),
    ).rejects.toMatchObject({ reason: 'invalid_input' });
  });

  test('window: a longer range is read for 30 days from its start, and asks for what it named', async () => {
    const r: ApprovalRule = { match: 'window', from: 'from', to: 'to', maxDays: 30 };
    const long = await callTerms(
      rule(r),
      { from: '2026-11-01T00:00:00Z', to: '2027-01-01T00:00:00Z' },
      at,
    );
    expect(long.input).toEqual({
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
    });
    expect(long.terms).toEqual({
      scope: { from: '2026-11-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' },
    });
  });

  test('window with titles: whether titles are shown must match exactly', async () => {
    const r: ApprovalRule = {
      match: 'window',
      from: 'from',
      to: 'to',
      maxDays: 30,
      titles: 'show',
    };
    const busy = await callTerms(rule(r), { ...range, show: false }, at);
    const titled = await callTerms(rule(r), { ...range, show: true }, at);
    expect(busy.terms).toEqual({ scope: { ...range, titles: false } });
    expect(titled.key).not.toBe(busy.key);
    expect(covers(r, approved(busy.terms), busy)).toBe(true);
    expect(covers(r, approved(busy.terms), titled)).toBe(false);
    expect(covers(r, approved(titled.terms), busy)).toBe(false);
    expect(covers(r, approved(titled.terms), titled)).toBe(true);
  });

  test('exact: the same inputs in any order and case of keys; paging ignored', async () => {
    const r: ApprovalRule = { match: 'exact', ignore: ['cursor'] };
    const a = await callTerms(rule(r), { query: 'from:bob', limit: 5 }, at);
    const b = await callTerms(rule(r), { limit: 5, query: 'from:bob', cursor: 'p2' }, at);
    expect(a.key).toBe(b.key);
    expect(covers(r, approved(a.terms), b)).toBe(true);
    const c = await callTerms(rule(r), { query: 'from:alice', limit: 5 }, at);
    expect(c.key).not.toBe(a.key);
    expect(covers(r, approved(a.terms), c)).toBe(false);
  });

  test('exact with narrower inputs: a search, words or a left-out input cover less (D248)', async () => {
    const r: ApprovalRule = {
      match: 'exact',
      narrower: { query: 'search', words: 'words', project: 'optional' },
    };
    const terms = async (input: Record<string, unknown>) =>
      (await callTerms(rule(r), input, at)).terms;
    const allows = async (given: Record<string, unknown>, asked: Record<string, unknown>) =>
      covers(r, approved(await terms(given)), await callTerms(rule(r), asked, at));
    expect(await allows({ query: 'rep' }, { query: 'report' })).toBe(true);
    expect(await allows({ query: 'rep' }, { query: 'prep' })).toBe(false);
    expect(await allows({ query: 'report' }, { query: 'rep' })).toBe(false);
    expect(await allows({ words: 'rep' }, { words: 'march report' })).toBe(true);
    expect(await allows({ words: 'rep' }, { words: 'prep' })).toBe(false);
    expect(await allows({}, { project: 'Groceries' })).toBe(true);
    expect(await allows({ project: 'Groceries' }, {})).toBe(false);
    expect(await allows({ project: 'Groceries' }, { project: 'Work' })).toBe(false);
    // Every other input must still be the same, and an unreadable search is not covered.
    expect(await allows({ query: 'rep', limit: 5 }, { query: 'report', limit: 6 })).toBe(false);
    expect(await allows({ query: 'rep' }, { query: 'report (' })).toBe(false);
  });

  test('recipients and event ranges', async () => {
    const to: ApprovalRule = { match: 'recipients', to: 'to' };
    const asked = await callTerms(rule(to), { to: ['Bob@Example.com', 'amy@example.com'] }, at);
    expect(asked.terms).toEqual({ scope: { to: ['amy@example.com', 'bob@example.com'] } });
    expect(
      covers(to, approved(asked.terms), await callTerms(rule(to), { to: 'bob@example.com' }, at)),
    ).toBe(true);
    expect(
      covers(to, approved(asked.terms), await callTerms(rule(to), { to: 'eve@example.com' }, at)),
    ).toBe(false);

    const events: ApprovalRule = { match: 'event_window', from: 'from', to: 'to' };
    const scope = approved({
      scope: { from: '2026-10-18T00:00:00.000Z', to: '2026-10-19T00:00:00.000Z' },
    });
    const inside = await callTerms(
      rule(events),
      { from: '2026-10-18T09:00:00Z', to: '2026-10-18T10:00:00Z' },
      at,
    );
    const outside = await callTerms(
      rule(events),
      { from: '2026-10-18T23:00:00Z', to: '2026-10-19T01:00:00Z' },
      at,
    );
    expect(covers(events, scope, inside)).toBe(true);
    expect(covers(events, scope, outside)).toBe(false);
    await expect(
      callTerms(rule(events), { from: '2026-10-18T09:00:00Z' }, at),
    ).rejects.toMatchObject({
      reason: 'invalid_input',
    });
  });
});

describe('one engine per kind of rule', () => {
  const at = new Date('2026-10-17T12:00:00Z');
  const capability = (rule: ApprovalRule) => ({
    id: 'x',
    approval: { rule, asks: '', purpose: '' },
  });
  const exact: ApprovalRule = { match: 'exact', ignore: ['cursor'] };
  const window: ApprovalRule = { match: 'window', from: 'from', to: 'to', maxDays: 30 };
  const titled: ApprovalRule = { ...window, titles: 'show' };
  const recipients: ApprovalRule = { match: 'recipients', to: 'to' };
  const events: ApprovalRule = { match: 'event_window', from: 'from', to: 'to' };

  test('every kind of rule has one', () => {
    expect(Object.keys(RULES).sort()).toEqual(['event_window', 'exact', 'recipients', 'window']);
  });

  // [rule, the call's input, the terms a request for it stores]
  test.each<[string, ApprovalRule, Record<string, unknown>, Record<string, unknown>]>([
    [
      'exact keeps the inputs, without paging',
      exact,
      { q: 'a', cursor: 'p' },
      { inputs: { q: 'a' } },
    ],
    ['exact drops what was left out', exact, { q: 'a', limit: undefined }, { inputs: { q: 'a' } }],
    ['window keeps the range named', window, range, { scope: range }],
    ['window left open stays open', window, {}, { scope: { from: null, to: null } }],
    [
      'window with titles says whether',
      titled,
      { ...range, show: false },
      { scope: { ...range, titles: false } },
    ],
    [
      'recipients, lower-cased and sorted',
      recipients,
      { to: ['B@x.com', 'a@x.com'] },
      { scope: { to: ['a@x.com', 'b@x.com'] } },
    ],
    [
      'an event range',
      events,
      { from: '2026-10-18T09:00:00Z', to: '2026-10-18T10:00:00Z' },
      { scope: { from: '2026-10-18T09:00:00.000Z', to: '2026-10-18T10:00:00.000Z' } },
    ],
  ])('terms: %s', async (_name, rule, input, terms) => {
    expect((await callTerms(capability(rule), input, at)).terms).toEqual(terms);
  });

  // [rule, an input the rule cannot read]
  test.each<[string, ApprovalRule, Record<string, unknown>]>([
    ['window backwards', window, { from: range.to, to: range.from }],
    ['window with a date that is none', window, { from: 'soon' }],
    ['recipients with nobody', recipients, { to: [] }],
    ['an event range open at an end', events, { from: range.from }],
    ['an event range backwards', events, { from: range.to, to: range.from }],
  ])('refused: %s', async (_name, rule, input) => {
    await expect(callTerms(capability(rule), input, at)).rejects.toMatchObject({
      reason: 'invalid_input',
    });
  });

  // [rule, the terms approved, the call's input, whether they cover it]
  test.each<[string, ApprovalRule, Record<string, unknown>, Record<string, unknown>, boolean]>([
    ['exact, the same inputs', exact, { inputs: { q: 'a' } }, { q: 'a', cursor: 'p2' }, true],
    ['exact, other inputs', exact, { inputs: { q: 'a' } }, { q: 'b' }, false],
    [
      'window, inside',
      window,
      { scope: range },
      { from: '2026-10-18T06:00:00Z', to: '2026-10-18T07:00:00Z' },
      true,
    ],
    [
      'window, past its end',
      window,
      { scope: range },
      { from: '2026-10-18T06:00:00Z', to: '2026-10-20T00:00:00Z' },
      false,
    ],
    [
      'window, open at the end',
      window,
      { scope: { from: range.from, to: null } },
      { from: '2026-12-01T00:00:00Z' },
      true,
    ],
    ['window, no scope', window, {}, range, false],
    [
      'window, busy only covers busy only',
      titled,
      { scope: { ...range, titles: false } },
      { ...range, show: false },
      true,
    ],
    [
      'window, busy only never titles',
      titled,
      { scope: { ...range, titles: false } },
      { ...range, show: true },
      false,
    ],
    [
      'window, a broken scope covers nothing',
      window,
      { scope: { from: 'soon', to: null } },
      range,
      false,
    ],
    [
      'recipients, all approved',
      recipients,
      { scope: { to: ['a@x.com', 'b@x.com'] } },
      { to: 'A@x.com' },
      true,
    ],
    [
      'recipients, one not approved',
      recipients,
      { scope: { to: ['a@x.com'] } },
      { to: ['a@x.com', 'c@x.com'] },
      false,
    ],
    [
      'an event range, inside',
      events,
      { scope: range },
      { from: '2026-10-18T09:00:00Z', to: '2026-10-18T10:00:00Z' },
      true,
    ],
    [
      'an event range, outside',
      events,
      { scope: range },
      { from: '2026-10-18T23:00:00Z', to: '2026-10-19T01:00:00Z' },
      false,
    ],
  ])('covers: %s', async (_name, rule, terms, input, expected) => {
    const call = await callTerms(capability(rule), input, at);
    expect(covers(rule, { terms } as Permission, call)).toBe(expected);
  });

  // [rule, a request's terms, what its owner's preview runs with]
  test.each<[string, ApprovalRule, Record<string, unknown>, Record<string, unknown>]>([
    ['exact, its inputs', exact, { inputs: { q: 'a' } }, { q: 'a' }],
    ['window, the range asked', window, { scope: range }, range],
    [
      'window, open ends left out',
      window,
      { scope: { from: range.from, to: null } },
      { from: range.from },
    ],
    [
      'window with titles, whether',
      titled,
      { scope: { ...range, titles: false } },
      { ...range, show: false },
    ],
    ['recipients, nothing to run', recipients, { scope: { to: ['a@x.com'] } }, {}],
    ['an event range, nothing to run', events, { scope: range }, {}],
  ])('request input: %s', (_name, rule, terms, expected) => {
    expect(requestInput(capability(rule), terms)).toEqual(expected);
  });
});
