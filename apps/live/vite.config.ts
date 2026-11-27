import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'live',
    // Only the offline parts (matrix, scoring, SQL); `pnpm live` runs the real thing.
    include: ['tests/**/*.test.ts'],
  },
});
