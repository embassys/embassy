import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'connector-todoist',
    include: ['tests/**/*.test.ts'],
  },
});
