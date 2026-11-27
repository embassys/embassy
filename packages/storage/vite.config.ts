import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'storage',
    include: ['tests/**/*.test.ts'],
  },
});
