import { defineConfig } from 'drizzle-kit';

// Generates SQL migrations only; Wrangler applies them (`wrangler d1 migrations apply`).
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema/index.ts',
  out: './drizzle',
});
