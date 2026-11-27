import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'central',
    include: ['tests/**/*.test.ts'],
  },
});
