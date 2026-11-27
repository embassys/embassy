import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'server',
    include: ['tests/**/*.test.ts'],
    // Setting up a tenant on a new database can take longer than 10 s while every suite runs.
    hookTimeout: 60_000,
  },
});
