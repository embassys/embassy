import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'connector-device',
    include: ['tests/**/*.test.ts'],
  },
});
