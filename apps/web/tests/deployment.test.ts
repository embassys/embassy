/**
 * A deployment's own build of the app (D69, D89): its brand, a page of its
 * own inside the app's header with a place there, and the server's pages
 * unchanged around it. The deployment's files use only what `@embassys/web`
 * exports.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSETS } from '@embassys/design';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { buildWebApp } from '../scripts/build.ts';
import { webApp, type StartHandler, type WebApp } from '../src/index.ts';

const ORIGIN = 'http://embassy.test';
const ME = {
  id: 'u1',
  handle: 'olive',
  handle_confirmed: true,
  email: 'olive@example.com',
  display_name: 'Olive Owner',
  avatar_url: null,
};

/**
 * The deployment's folder, as it would keep it: its router, with its brand
 * and a place in the header, and a page, which uses the app's session.
 */
const ROUTER = `import { createAppRouter } from '@embassys/web/router';
import { routeTree } from './routeTree.gen';

export const getRouter = () =>
  createAppRouter(routeTree, {
    brand: { name: 'Acme Embassy' },
    nav: [{ to: '/app/billing', label: 'Billing' }],
    head: { meta: [{ name: 'description', content: 'Acme' }] },
  });
`;
const BILLING = `import { createFileRoute } from '@tanstack/react-router';
import { PageTitle, useBrand, useReady } from '@embassys/web/app';

export const Route = createFileRoute('/_workspace/billing')({ component: Billing });

function Billing() {
  const { me } = useReady();
  const brand = useBrand();
  return <PageTitle kind="plain" title={'Billing for ' + me.display_name}><p>{brand.name}</p></PageTitle>;
}
`;

const WEB = fileURLToPath(new URL('..', import.meta.url));
let folder: string;

/** Writes the deployment's folder inside this package, where its imports resolve. */
async function deployment(pages: Record<string, string>): Promise<string> {
  const src = join(folder, `d${Math.random().toString(36).slice(2)}`, 'start');
  await mkdir(join(src, 'routes/_workspace'), { recursive: true });
  await writeFile(join(src, 'router.tsx'), ROUTER);
  for (const [name, body] of Object.entries(pages)) await writeFile(join(src, name), body);
  return src;
}

function answer(path: string): Response {
  const pathname = path.split('?')[0]!;
  if (pathname === '/v1/me') return Response.json(ME);
  if (pathname === '/app/api/setup')
    return Response.json({
      connectors: [],
      catalog: [],
      callback_url: '',
      mcp_url: '',
      admin: false,
    });
  if (pathname === '/v1/access')
    return Response.json({ role: 'owner', grants: [], saved_links: [], next_cursor: null });
  return Response.json([], { headers: { 'x-total-count': '0' } });
}

function render(web: WebApp, path: string) {
  return web.render(new Request(ORIGIN + path), {
    nonce: 'n0nce',
    api: async (api) => answer(api),
  });
}

let web: WebApp;
let browser: Browser;
beforeAll(async () => {
  folder = await mkdtemp(join(WEB, '.test-'));
  const src = await deployment({ 'routes/_workspace/billing.tsx': BILLING });
  const out = join(src, '..');
  await buildWebApp({ src, out });
  const { default: handler } = (await import(pathToFileURL(join(out, 'server.js')).href)) as {
    default: StartHandler;
  };
  const { CLIENT } = (await import(pathToFileURL(join(out, 'client.ts')).href)) as {
    CLIENT: Record<string, string>;
  };
  web = webApp(handler, CLIENT);
  const executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
});
afterAll(async () => {
  await browser?.close();
  await rm(folder, { recursive: true, force: true });
});

describe("a deployment's own build", () => {
  test("renders its page on the server inside the app's header", async () => {
    const response = await render(web, '/app/billing');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("'nonce-n0nce'");
    const html = await response.text();
    expect(html).toContain('Billing for Olive Owner');
    expect(html).toContain('class="topbar"');
  });

  test('names its brand and its place in the header', async () => {
    const html = await (await render(web, '/app/billing')).text();
    expect(html).toContain('<title>Acme Embassy</title>');
    expect(html).toContain('<meta name="description" content="Acme"');
    expect(html).toContain('aria-label="Server: Acme Embassy"');
    expect(html).toMatch(
      /<a[^>]*href="\/app\/billing"[^>]*aria-current="page"|<a[^>]*aria-current="page"[^>]*href="\/app\/billing"/,
    );
    expect(html).not.toContain('Embassys');
  });

  test("keeps the app's own pages", async () => {
    const html = await (await render(web, '/app/people')).text();
    expect(html).toMatch(
      /<a[^>]*aria-current="page"[^>]*href="\/app\/people"|<a[^>]*href="\/app\/people"[^>]*aria-current="page"/,
    );
  });

  test('starts in the browser, and moves between its page and the app’s', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    let pages = 0;
    await page.route(`${ORIGIN}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/app') && !url.pathname.startsWith('/app/api/')) {
        pages++;
        const response = await render(web, url.pathname + url.search);
        return route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: Buffer.from(await response.arrayBuffer()),
        });
      }
      const script = web.files[url.pathname];
      if (script !== undefined)
        return route.fulfill({ contentType: 'text/javascript', body: script });
      const asset = ASSETS[url.pathname];
      if (asset)
        return route.fulfill({
          contentType: asset.type,
          body: asset.base64 ? Buffer.from(asset.body, 'base64') : asset.body,
        });
      const response = answer(url.pathname + url.search);
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    });
    try {
      await page.goto(`${ORIGIN}/app/billing`);
      await page.getByRole('heading', { name: 'Billing for Olive Owner' }).waitFor();
      await page.getByRole('link', { name: 'People' }).click();
      await page.waitForURL(`${ORIGIN}/app/people`);
      await page.goBack();
      await page.getByRole('heading', { name: 'Billing for Olive Owner' }).waitFor();
      // One page from the server; the rest in the browser.
      expect(pages).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("refuses a page at an address the app's pages already use", async () => {
    const src = await deployment({
      'routes/_workspace/home.tsx': BILLING.replaceAll('billing', 'home'),
    });
    await expect(buildWebApp({ src })).rejects.toThrow(/home/);
  });
});
