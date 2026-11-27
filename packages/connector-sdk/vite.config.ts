import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'connector-sdk',
    include: ['tests/**/*.test.ts'],
  },
});
