/** Builds the deployment's own web app from start/ into generated/ with the installed `buildWebApp`. */
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildWebApp } from '@embassys/web/build';

const out = fileURLToPath(new URL('./generated', import.meta.url));
await mkdir(out, { recursive: true });
await buildWebApp({ src: fileURLToPath(new URL('./start', import.meta.url)), out });
console.log("built the deployment's own web app");
