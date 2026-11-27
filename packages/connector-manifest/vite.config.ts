import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'connector-manifest',
    include: ['tests/**/*.test.ts'],
  },
});
