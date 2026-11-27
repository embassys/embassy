// A kind of data Envoy's catalog has not got, as a server adds a plugin's to
// the catalog it serves (apps/server/src/plugin-catalog.ts): the app names,
// marks and words it from those entries, with no change here.
import './catalog';
import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';
import catalog from '../../../contracts/catalog/catalog.json';
import { setCatalog, type Catalog } from '../app/catalog';
import { capability, kindIcon } from '../app/format';
import { askText, plainName, seesLine, theirAsk, usedPhrase } from '../app/plain';
import type { PermissionRequest } from '../app/types';

const served = {
  ...catalog,
  kinds: [
    ...catalog.kinds,
    {
      id: 'note',
      display_name: 'Notes',
      symbol: 'generic',
      renderer: 'generic',
      noun: { one: 'note', other: 'notes' },
      order: 100,
      fields: { id: 'ID', title: 'Title', body: 'Body' },
    },
  ],
  capabilities: [
    ...catalog.capabilities,
    {
      id: 'notes.find',
      kind: 'note',
      title: 'Read notes',
      effect: 'read',
      pagination: false,
      connectors: ['acme_notes'],
      renderer: 'generic',
      mcp: { tool: 'read_notes' },
      present: {
        purpose: 'Read notes',
        asks: 'read your notes',
        theirs: 'read their notes',
        name: 'Read notes',
        done: { none: 'read no notes', one: 'read 1 note', other: 'read {count} notes' },
        done_theirs: { none: 'read no notes', one: 'read 1 note', other: 'read {count} notes' },
        shared: { one: 'shared 1 note', other: 'shared {count} notes' },
      },
    },
  ],
  connectors: [
    ...catalog.connectors,
    {
      slug: 'acme_notes',
      kind: 'note',
      provider: 'notes',
      display_name: 'Acme Notes',
      availability: 'enabled',
      platforms: ['android', 'apple', 'web'],
      connect: 'oauth',
    },
  ],
  contracts: { ...catalog.contracts, 'notes.find': 'notes.find' },
  served_by: { ...catalog.served_by, 'notes.find': ['acme_notes'] },
};

test('names, marks and words a kind it has no layout of its own for', () => {
  setCatalog(served as unknown as Catalog);
  try {
    assert.equal(capability('acme_notes'), 'Notes');
    assert.equal(kindIcon('acme_notes'), 'file');
    assert.equal(askText('notes.find@1', { query: 'eggs' }, 'Read notes'), 'read your notes');
    assert.equal(
      theirAsk({
        template_ref: 'notes.find@1',
        params: { query: 'eggs' },
      } as unknown as PermissionRequest),
      'read their notes',
    );
    assert.equal(plainName('notes.find@1', 'Read notes'), 'Read notes');
    assert.equal(seesLine([{ template: 'notes.find@1', connector: 'acme_notes' }], 'out'), 'Notes');
    assert.equal(
      seesLine([{ template: 'notes.find@1', connector: 'acme_notes' }], 'in'),
      'Their notes',
    );
    assert.equal(
      usedPhrase(
        { action: 'read', outcome: 'ok', records_returned: 3, connector_slug: 'acme_notes' },
        'notes.find@1',
      ),
      'read 3 notes',
    );
  } finally {
    setCatalog(catalog as unknown as Catalog);
  }
});
