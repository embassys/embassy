import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'people',
    include: ['tests/**/*.test.ts'],
  },
});
