import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'storage-postgres',
    include: ['tests/**/*.test.ts'],
  },
});
