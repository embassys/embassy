/** Writes `src/card.ts`; run after changing app/. With `--print`, prints it instead. */
import { writeFile } from 'node:fs/promises';

// Vite picks some packages' builds by NODE_ENV; the test runner sets it to test.
process.env.NODE_ENV = 'production';
const { renderModule } = await import('./render.ts');
const module = await renderModule();
if (process.argv.includes('--print')) {
  process.stdout.write(module);
} else {
  await writeFile(new URL('../src/card.ts', import.meta.url), module);
  console.log('wrote src/card.ts');
}
