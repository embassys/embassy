import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'connector-google',
    include: ['tests/**/*.test.ts'],
  },
});
