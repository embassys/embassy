import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'auth',
    include: ['tests/**/*.test.ts'],
  },
});
