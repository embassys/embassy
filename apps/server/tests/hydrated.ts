/** Waits for the server-rendered web app to finish hydrating in Chromium before clicking its controls. */
import type { Page } from 'playwright-core';

/** Waits for React to attach listeners on the current server-rendered app page. */
export async function hydrated(page: Page): Promise<void> {
  await page.locator('html[data-ready]').waitFor({ timeout: 20_000 });
}

/** Navigates to an app page and waits for hydration to finish. */
export async function goto(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await hydrated(page);
}
