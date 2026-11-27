import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'web',
    include: ['tests/**/*.test.ts'],
    // West of Greenwich, so a calendar day read as a UTC instant fails.
    env: { TZ: 'America/Los_Angeles' },
    // Building the app for the freshness check takes a while.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
