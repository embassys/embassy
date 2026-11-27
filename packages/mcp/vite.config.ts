import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    name: 'mcp',
    include: ['tests/**/*.test.ts'],
  },
});
