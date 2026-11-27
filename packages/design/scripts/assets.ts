/** Writes `src/assets.ts`; run after changing styles/, fonts/ or art/. */
import { writeFile } from 'node:fs/promises';
import { renderAssets } from './render-assets.ts';

await writeFile(new URL('../src/assets.ts', import.meta.url), await renderAssets());
console.log('wrote src/assets.ts');
