/**
 * A host of one's own on the installed packages: `createEmbassy` over the
 * Postgres storage (PGlite), serving the built-in web SPA with a custom brand.
 * The Postgres migrations are where `@embassys/storage-postgres/migrations` says.
 */
import { existsSync } from 'node:fs';
import { createEmbassy, type EmbassyOptions } from '@embassys/server';
import { ADMIN, Browser, SECRET, setUp } from '@embassys/server/testing';
import { migrationsUrl } from '@embassys/storage-postgres/migrations';
import { testStorage } from '@embassys/storage-postgres/testing';

// The migrations a host's bundle carries are in the installed package.
if (!existsSync(new URL('meta/_journal.json', migrationsUrl)))
  throw new Error(`no migrations at ${migrationsUrl.href}`);

const harness = await testStorage();
try {
  const options: EmbassyOptions = {
    secret: SECRET,
    storage: harness.storage,
    brand: { name: 'Acme', description: 'Acme consent broker' },
    platform: { fetchClientMetadata: async () => new Response('none', { status: 404 }) },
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

  const page = await browser.request('/app/people');
  const html = await page.text();
  if (page.status !== 200 || !html.includes('Acme') || !html.includes('Acme consent broker'))
    throw new Error(`/app/people answered ${page.status}: ${html.slice(0, 2000)}`);
  const me = await browser.request('/v1/me');
  if (me.status !== 200 || !(await me.text()).includes(ADMIN.email))
    throw new Error(`/v1/me answered ${me.status}`);
  await embassy.idle();
  console.log('the host serves the app with custom brand and description');
} finally {
  await harness.close();
}
