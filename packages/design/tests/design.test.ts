import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vite-plus/test';
import { renderAssets } from '../scripts/render-assets.ts';
import { PENNANT } from '../src/brand.ts';
import {
  ASSETS,
  brandWordmark,
  EMBASSYS_FAVICON,
  EMBASSYS_WORDMARK,
  FAVICON,
  FONT_PRELOADS,
  STYLESHEET,
  textWordmark,
  wordmark,
} from '../src/index.ts';

describe('design assets', () => {
  it('match styles/, fonts/ and art/ (run `pnpm --filter @embassys/design assets`)', async () => {
    const written = await readFile(new URL('../src/assets.ts', import.meta.url), 'utf8');
    expect(written).toBe(await renderAssets());
  });

  it('serve every file the stylesheet and pages name', () => {
    const css = ASSETS[STYLESHEET];
    expect(css?.type).toMatch(/^text\/css/);
    const urls = [...css!.body.matchAll(/url\("?(\/assets\/[^")]+)"?\)/g)].map((m) => m[1]!);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of [...urls, ...FONT_PRELOADS, FAVICON, EMBASSYS_FAVICON])
      expect(ASSETS[url], url).toBeDefined();
  });
});

describe('wordmark', () => {
  it('draws the letters in the text colour and the pennant in its red', () => {
    const svg = wordmark('big');
    expect(svg).toContain('class="wmark big"');
    expect(svg).toContain('fill="currentColor"');
    expect(svg).toContain('#B84E36');
  });
});

describe("a brand's wordmark", () => {
  it("serves Embassys' wordmark as an image, from the same outlines", () => {
    const asset = ASSETS[EMBASSYS_WORDMARK];
    expect(asset?.type).toBe('image/svg+xml');
    expect(asset?.body).toContain(PENNANT);
  });

  it("draws Embassys' outlines for Embassys' wordmark, an image for another, else the name", () => {
    expect(brandWordmark({ name: 'Embassys', wordmark: EMBASSYS_WORDMARK }, 'big')).toBe(
      wordmark('big'),
    );
    expect(brandWordmark({ name: 'Acme', wordmark: '/assets/acme.svg' })).toContain(
      '<img class="wm-svg" src="/assets/acme.svg" alt="Acme">',
    );
    expect(brandWordmark({ name: 'A <b> & co' })).toBe(textWordmark('A <b> & co'));
    expect(textWordmark('A <b>', 'big')).toBe('<span class="wmark big">A &#60;b&#62;</span>');
  });
});
