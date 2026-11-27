/**
 * A host of one's own on the installed packages: `createEmbassy` over the
 * Postgres storage (PGlite), serving the deployment's own build of the web
 * app (web/, built with `buildWebApp` first). Its admin sets it up, and the
 * deployment's page renders inside the app with their name. The Postgres
 * migrations are where `@embassys/storage-postgres/migrations` says.
 */
import { existsSync } from 'node:fs';
import { createEmbassy, type EmbassyOptions } from '@embassys/server';
import { ADMIN, Browser, SECRET, setUp } from '@embassys/server/testing';
import { migrationsUrl } from '@embassys/storage-postgres/migrations';
import { testStorage } from '@embassys/storage-postgres/testing';
import { webApp } from '@embassys/web';
import { CLIENT } from './web/generated/client.ts';
import handler from './web/generated/server.js';

// The migrations a host's bundle carries are in the installed package.
if (!existsSync(new URL('meta/_journal.json', migrationsUrl)))
  throw new Error(`no migrations at ${migrationsUrl.href}`);

const harness = await testStorage();
try {
  const options: EmbassyOptions = {
    secret: SECRET,
    storage: harness.storage,
    platform: { fetchClientMetadata: async () => new Response('none', { status: 404 }) },
    web: webApp(handler, CLIENT),
  };
  const embassy = await createEmbassy(options);
  const browser = new Browser(() => embassy.app);

  const home = await browser.request('/');
  if (home.headers.get('location') !== '/app/setup')
    throw new Error(`before setup, / answered ${home.status} ${home.headers.get('location')}`);
  await setUp(browser);
  // The app asks a new account for a username before its other pages.
  const chosen = await browser.request('/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'ada' }),
  });
  if (chosen.status !== 200) throw new Error(`choosing a username answered ${chosen.status}`);

  const page = await browser.request('/app/billing');
  const html = await page.text();
  if (page.status !== 200 || !html.includes(`Billing for ${ADMIN.name}`) || !html.includes('Acme'))
    throw new Error(`/app/billing answered ${page.status}: ${html.slice(0, 2000)}`);
  const own = await browser.request('/app/people');
  if (own.status !== 200) throw new Error(`/app/people answered ${own.status}`);
  await embassy.idle();
  console.log("the host serves the deployment's own page and the app's");
} finally {
  await harness.close();
}
