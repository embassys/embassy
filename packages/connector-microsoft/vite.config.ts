import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'connector-microsoft',
    include: ['tests/**/*.test.ts'],
  },
});
