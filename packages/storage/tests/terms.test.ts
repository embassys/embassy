import { describe, expect, test } from 'vite-plus/test';
import { checkPermissionTerms, parsePermissionTerms } from '../src/terms.ts';

/**
 * The shapes stored `terms` hold today, as core writes them (requests,
 * approvals, extensions, share links), and as rows written before or by
 * other code may hold them. Each must read back as it was stored.
 */
const TODAY = {
  exact: { inputs: { query: 'from:ana', page_size: 10 } },
  window: { scope: { from: '2026-10-17T00:00:00.000Z', to: null, titles: false } },
  openWindow: { scope: { from: null, to: null } },
  recipients: { scope: { to: ['ana@example.com', 'bo@example.com'] } },
  eventWindow: { scope: { from: '2026-10-17T09:00:00.000Z', to: '2026-10-17T10:00:00.000Z' } },
  approvedRead: {
    inputs: { query: 'invoices' },
    bindings: { calendars: ['primary'] },
    account_bindings: { 'conn-1': { calendars: ['work'] } },
    attachment_downloads: true,
    returned_fields: ['subject', 'from'],
    before_release: true,
  },
  approvedWrite: {
    inputs: { to: ['ana@example.com'], subject: 'Hi' },
    before_mutation: true,
    reviewed_digest: 'b2f1c4',
  },
  extension: { scope: { from: '2026-10-17T00:00:00.000Z', to: null }, extends: 'p-old' },
  shareLink: { returned_fields: ['start', 'end'], bindings: { calendars: ['primary'] } },
  checkedLater: { inputs: {}, before_release: true },
  empty: {},
} as const;

describe('permission terms', () => {
  test.each(Object.entries(TODAY))('%s reads back as stored', (_name, stored) => {
    expect(parsePermissionTerms(structuredClone(stored))).toEqual(stored);
    // As D1 hands back a JSON text column, and as written again.
    expect(parsePermissionTerms(JSON.stringify(stored))).toEqual(stored);
    expect(checkPermissionTerms(structuredClone(stored) as never)).toEqual(stored);
  });

  test('keys this version does not read are kept, as a later server or older code wrote them', () => {
    const legacy = {
      inputs: { day: '2026-10-17' },
      narrow: { returned_fields: ['title'] },
      guardrails: { before_release: false },
      constraints: { once: true },
    };
    expect(parsePermissionTerms(legacy)).toEqual(legacy);
  });

  test('a known key with the wrong shape is left out, as each reader ignored one', () => {
    expect(
      parsePermissionTerms({
        inputs: 'not an object',
        before_release: 'yes',
        returned_fields: 'subject',
        attachment_downloads: 1,
        extends: 42,
        bindings: ['primary'],
        scope: { to: 7 },
        reviewed_digest: 'kept',
      }),
    ).toEqual({ reviewed_digest: 'kept' });
  });

  test('anything but an object reads as no terms', () => {
    for (const value of [null, 'not json {', '[1,2]', 3, []])
      expect(parsePermissionTerms(value)).toEqual({});
  });

  test('a row of a later version is refused rather than misread', () => {
    expect(() => parsePermissionTerms({ v: 2, inputs: {} })).toThrow(/version 2/);
    expect(parsePermissionTerms({ v: 1, inputs: {} })).toEqual({ v: 1, inputs: {} });
  });

  test('malformed terms are refused before they are written', () => {
    expect(() => checkPermissionTerms({ before_release: 'yes' } as never)).toThrow();
  });
});
