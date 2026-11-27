import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vite-plus';
import { copyRepository } from '../../scripts/copy-repository.ts';

// Tests run inside workerd through Cloudflare's Vitest plugin; dev and build use the Vite plugin.
const testing = Boolean(process.env.VITEST);
// At the repository root, where the Deploy to Cloudflare button reads it.
const configPath = '../../wrangler.jsonc';

export default defineConfig({
  // The copy this is built from, for the admin page's Update now button (D179).
  // Workers Builds names no repository, so it is the clone's origin.
  define: { __EMBASSY_COPY__: JSON.stringify(copyRepository()) },
  plugins: [
    testing
      ? cloudflareTest(async () => ({
          wrangler: { configPath },
          miniflare: {
            // Test configuration, standing in for `vars` and secrets.
            bindings: {
              // Overrides a local .dev.vars too.
              EMBASSY_SECRET: 'worker-test-deploy-secret-0123456789abcdefghij',
              TEST_MIGRATIONS: await readD1Migrations(
                fileURLToPath(new URL('../../packages/storage-d1/drizzle', import.meta.url)),
              ),
            },
          },
        }))
      : // A fixed environment name keeps the build in dist/embassy whatever the Worker is called.
        cloudflare({ configPath, viteEnvironment: { name: 'embassy' } }),
  ],
  test: {
    name: 'cloudflare',
    include: ['tests/**/*.test.ts'],
    // The first request loads the whole Worker bundle into workerd.
    testTimeout: 30_000,
  },
});
