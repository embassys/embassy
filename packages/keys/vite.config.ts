import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'keys',
    include: ['tests/**/*.test.ts'],
  },
});
