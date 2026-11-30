/**
 * Catalog ids: uuid5 of a URL in the `https://envoy.embassys.ai` namespace, so
 * they match `contracts/catalog` and the ids the Embassys apps keep
 * (docs/compatibility.md). And what the setup offers to connect.
 */
import { deviceCalendar, deviceLocation } from '@embassys/connector-device';
import { google } from '@embassys/connector-google';
import { ConnectorRegistry } from '@embassys/connector-sdk';
import { toolsOf } from '@embassys/core';
import { describe, expect, test } from 'vite-plus/test';
import connectors from '../../../contracts/catalog/connectors.json' with { type: 'json' };
import templates from '../../../contracts/catalog/templates.json' with { type: 'json' };
import {
  CATALOG_ID_NAMESPACE,
  catalogId,
  setupCatalog,
  URL_NAMESPACE,
  uuid5,
} from '../src/catalog.ts';
import { ClientContract } from '../src/client-contract.ts';
import { defaultConnectors } from '../src/connectors.ts';

describe('ids', () => {
  test("uuid5 gives the catalog's connector and template ids", async () => {
    for (const connector of connectors)
      expect(
        await uuid5(URL_NAMESPACE, `${CATALOG_ID_NAMESPACE}/connectors/${connector.slug}`),
      ).toBe(connector.id);
    for (const template of templates)
      expect(await uuid5(URL_NAMESPACE, `${CATALOG_ID_NAMESPACE}/templates/${template.ref}`)).toBe(
        template.id,
      );
  });

  test('the namespace is fixed, since the apps keep ids made in it', () => {
    expect(CATALOG_ID_NAMESPACE).toBe('https://envoy.embassys.ai');
  });

  test('a connector the catalog has not got gets an id the same way', async () => {
    expect(await catalogId('acme_notes')).toBe(
      await uuid5(URL_NAMESPACE, 'https://envoy.embassys.ai/connectors/acme_notes'),
    );
  });
});

describe('the setup', () => {
  const registry = new ConnectorRegistry()
    .add(google, { clientId: 'test.apps.googleusercontent.com', clientSecret: 'google-secret' })
    .add(deviceLocation, {})
    .add(deviceCalendar, {});
  const contract = new ClientContract(defaultConnectors());
  const slugs = (list: { slug: string }[]) => list.map((c) => c.slug).sort();

  test("offers to connect only what POST /v1/connections/start takes, never the owner's devices", async () => {
    // An iPhone or iPad adds its own location and calendar; a Mac or the web
    // cannot, and connections/start refuses them with connector_does_not_use_oauth.
    const setup = await setupCatalog(registry, contract, new Set());
    expect(slugs(setup.connectors)).toEqual(['google_calendar', 'google_docs', 'google_gmail']);
    // The catalog still describes them, so devices already connected are drawn.
    expect(slugs(setup.catalog)).toEqual(
      expect.arrayContaining(['envoy_calendar', 'envoy_location', 'google_calendar']),
    );
  });

  test('leaves out a service the admin turned off', async () => {
    const setup = await setupCatalog(registry, contract, new Set(['google_gmail']));
    expect(slugs(setup.connectors)).toEqual(['google_calendar', 'google_docs']);
  });
});

describe('tools (D263)', () => {
  // The connector's and agent's pages list every tool by its label, so a
  // new capability shows there with no change to the pages; this keeps each
  // one named for them, and two tools of one kind of data apart.
  test('every built-in tool has a short name for the pages, distinct within its kind of data', () => {
    for (const plugin of defaultConnectors()) {
      const names = new Map<string, string>();
      for (const capability of plugin.connector.capabilities) {
        expect(
          capability.label,
          `${plugin.connector.id}: ${capability.id} has no label`,
        ).toBeTruthy();
        for (const tool of toolsOf(capability)) {
          const key = `${tool.kind} ${tool.label}`;
          expect(names.get(key), `${plugin.connector.id}: "${tool.label}" twice`).toBeUndefined();
          names.set(key, tool.id);
        }
      }
      expect(names.size, `${plugin.connector.id} has tools`).toBeGreaterThan(0);
    }
  });
});
