// People (D184): a person's tiles, one per kind of data, each with its own
// state: asked for, ending within two days, acting for you; a side with
// nothing live or asked for has no line (2026-11-22).
import './catalog';
import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';
import type { Perm, PersonGroup } from '../app/pages/model';
import { shownLines, tilesOf } from '../app/pages/People';
import type { PermissionRequest } from '../app/types';

const perm = (template: string, connector: string, ends: Date | null = null) =>
  ({
    g: { template, connector, status: 'active' },
    state: 'active',
    ends,
    accounts: [],
  }) as unknown as Perm;
const group = (live: Perm[], waiting: PermissionRequest[] = [], ended: Perm[] = []) =>
  ({ live, perms: [...live, ...ended], waiting }) as unknown as PersonGroup;
const past = new Date(Date.now() - 86_400_000);
/** A permission that ended: revoked, expired by its status, or past its end date while its status still says active. */
const gone = (
  how: 'revoked' | 'expired' | 'lapsed',
  template = 'calendar.read@1',
  connector = 'google_calendar',
) =>
  ({
    g: { template, connector, status: how === 'lapsed' ? 'active' : how },
    state: 'ended',
    ends: how === 'revoked' ? null : past,
    accounts: [],
  }) as unknown as Perm;
const ask = (id: string, template_ref: string, connector_slug: string) =>
  ({ id, template_ref, connector_slug }) as PermissionRequest;

test("one tile per kind, what is asked for first, and each tile's state", () => {
  const soon = new Date(Date.now() + 60 * 60 * 1000);
  const tiles = tilesOf(
    group(
      [
        perm('calendar.read@1', 'google_calendar'),
        perm('calendar.create_event@1', 'google_calendar'),
        perm('email.query@1', 'gmail', soon),
      ],
      [ask('r1', 'notes.read@1', 'google_docs')],
    ),
    null,
  );
  assert.deepEqual(
    tiles.map((t) => [t.kind, !!t.ask, !!t.soon, !!t.acts]),
    [
      ['Documents', true, false, false],
      ['Email', false, true, false],
      ['Calendar', false, false, true],
    ],
  );
  assert.equal(tiles[0]!.ask?.id, 'r1');
  // The chip says the day it ends.
  assert.equal(tiles[1]!.soon?.getTime(), soon.getTime());
});

test('nobody, or nothing live, has no tiles', () => {
  assert.deepEqual(tilesOf(undefined, null), []);
  assert.deepEqual(tilesOf(group([]), null), []);
});

test('a side whose sharing ended has no tiles, so no line', () => {
  const ended = group(
    [],
    [],
    [gone('revoked', 'email.query@1', 'gmail'), gone('expired'), gone('lapsed')],
  );
  assert.deepEqual(tilesOf(ended, null), []);
  // Something live or asked for shows; what ended does not.
  assert.deepEqual(
    tilesOf(group([perm('email.query@1', 'gmail')], [], [gone('revoked')]), null).map(
      (t) => t.kind,
    ),
    ['Email'],
  );
  assert.deepEqual(
    tilesOf(group([], [ask('r1', 'email.query@1', 'gmail')], [gone('revoked')]), null).map((t) => [
      t.kind,
      !!t.ask,
    ]),
    [['Email', true]],
  );
});

test('a person shows a line for each side with tiles, on the side the switch shows', () => {
  const tile = { kind: 'Email', icon: 'mail' };
  const both = { sees: [tile], shares: [tile] };
  const yours = { sees: [tile], shares: [] };
  const none = { sees: [], shares: [] };
  assert.equal(shownLines(both, ''), 2);
  assert.equal(shownLines(both, 'yours'), 1);
  assert.equal(shownLines(both, 'theirs'), 1);
  assert.equal(shownLines(yours, 'theirs'), 0);
  // Nothing left either way: behind the row at the foot.
  assert.equal(shownLines(none, ''), 0);
});
