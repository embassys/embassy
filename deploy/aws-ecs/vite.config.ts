import { defineConfig } from 'vite-plus';

// Outside the repository's workspace (its own install), so it lints and
// type-checks itself, as the root's lint does for the rest; the root's
// `vp check` formats it.
export default defineConfig({
  lint: {
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    plugins: ['typescript'],
    options: { typeAware: true, typeCheck: true },
    ignorePatterns: ['cdk.out/**', 'cdk.out.full/**'],
    rules: { 'vite-plus/prefer-vite-plus-imports': 'error' },
  },
  test: {
    name: 'aws-ecs',
    include: ['tests/**/*.test.ts'],
    // Each test synthesizes the stacks.
    testTimeout: 60_000,
  },
});
