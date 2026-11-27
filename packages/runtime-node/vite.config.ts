import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'runtime-node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
