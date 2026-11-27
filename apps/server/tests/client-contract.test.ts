/**
 * The client API's names for what a permission covers (`contracts/catalog`),
 * from the connectors' plugins (D109).
 */
import { google } from '@embassys/connector-google';
import { describe, expect, test } from 'vite-plus/test';
import { ClientContract, envoyParams, templateRefs, termsInput } from '../src/client-contract.ts';
import { defaultConnectors } from '../src/connectors.ts';

const contract = new ClientContract(defaultConnectors());
const apiNamesOf = contract.names.bind(contract);

describe('the client contract', () => {
  test("give the catalog's contract and connector for each capability it has", () => {
    const names = Object.fromEntries(google.capabilities.map((c) => [c.id, apiNamesOf(c, google)]));
    expect(names['calendar.events']).toEqual({
      templateRef: 'calendar.read@1',
      templateName: 'Read calendar',
      connectorSlug: 'google_calendar',
      connectorDisplayName: 'Google Calendar',
    });
    expect(names['calendar.write']).toEqual({
      templateRef: 'calendar.write@1',
      templateName: 'Add calendar events',
      connectorSlug: 'google_calendar',
      connectorDisplayName: 'Google Calendar',
    });
    expect(apiNamesOf({ id: 'email.search', kind: 'email', title: 'Read email' }, google)).toEqual({
      templateRef: 'email.query@1',
      templateName: 'Read email matching a search',
      connectorSlug: 'google_gmail',
      connectorDisplayName: 'Gmail',
    });
  });

  test("name send_email, read_doc and each write_doc action with the catalog's contracts", () => {
    const by = (id: string) => google.capabilities.find((c) => c.id === id)!;
    expect(apiNamesOf(by('email.send'), google)).toMatchObject({
      templateRef: 'email.send_to@1',
      connectorSlug: 'google_gmail',
    });
    expect(apiNamesOf(by('docs.search'), google)).toMatchObject({
      templateRef: 'docs.search@1',
      connectorSlug: 'google_docs',
    });
    const write = (action: string) =>
      apiNamesOf(by('docs.write'), google, termsInput({ inputs: { action } })).templateRef;
    expect(['create', 'append', 'replace', 'comment'].map(write)).toEqual([
      'docs.create@1',
      'docs.append@1',
      'docs.replace@1',
      'docs.comment@2',
    ]);
    expect(termsInput({ scope: { to: ['a@b.co'] } })).toBeUndefined();
  });

  test('name one the catalog has not got in the same shape', () => {
    expect(
      apiNamesOf(
        { id: 'notes.search', kind: 'notes', title: 'Read notes' },
        { id: 'acme', displayName: 'Acme' },
      ),
    ).toEqual({
      templateRef: 'notes.search@1',
      templateName: 'Read notes',
      connectorSlug: 'acme_notes',
      connectorDisplayName: 'Acme',
    });
  });

  test('reads params and windows from the plugins', () => {
    expect(contract.params('email.search', { query_search: 'from:a' })).toEqual({
      query: 'from:a',
    });
    expect(
      contract.linkParams('calendar.events', { from: 'a', to: 'b', show_titles: true }),
    ).toEqual({ window: { start: 'a', end: 'b' }, show_titles: true });
    expect(contract.inputOfParams('calendar.events', { window: { start: 'a', end: 'b' } })).toEqual(
      { from: 'a', to: 'b' },
    );
    expect(contract.capabilityOfTemplate('email.query@1')).toBe('email.search');
    expect(contract.templateRefs('docs.write')).toContain('docs.comment@2');
    expect(contract.namesIn('calendar.events', 'device-calendar')).toMatchObject({
      templateRef: 'calendar.read@1',
      connectorSlug: 'envoy_calendar',
    });
    // A provider's connector before a device when the account is not known.
    expect(contract.namesIn('calendar.events').connectorSlug).toBe('google_calendar');
    expect(contract.slugOf('device-location', 'location')).toBe('envoy_location');
    // The module's plain functions still answer for the default connectors.
    expect(templateRefs('email.search')).toEqual(['email.query@1']);
    expect(envoyParams('docs.search', { query_search: 'x' })).toEqual({ query: 'x' });
  });

  test('refuses two plugins that name one service or capability differently', () => {
    const [googlePlugin] = defaultConnectors();
    const twin = {
      ...googlePlugin!,
      connector: { ...googlePlugin!.connector, id: 'google-two' },
    };
    expect(() => new ClientContract([googlePlugin!, twin])).toThrow(
      'service google_calendar is google',
    );
  });
});
