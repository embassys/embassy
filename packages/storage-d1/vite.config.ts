import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vite-plus';

// The tests run inside workerd against a local D1, with this package's migrations.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      miniflare: {
        compatibilityDate: '2026-10-01',
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: ['DB', 'MIGRATION_DB', 'AUDIT_DB', 'OWN_ACCESS_DB'],
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(
            fileURLToPath(new URL('drizzle', import.meta.url)),
          ),
        },
      },
    })),
  ],
  test: {
    name: 'storage-d1',
    include: ['tests/**/*.test.ts'],
  },
});
