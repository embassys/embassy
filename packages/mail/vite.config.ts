import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'mail',
    include: ['tests/**/*.test.ts'],
  },
});
