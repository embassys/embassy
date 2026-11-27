import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'storage-sql',
    include: ['tests/**/*.test.ts'],
  },
});
