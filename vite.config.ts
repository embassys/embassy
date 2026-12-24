import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    singleQuote: true,
    semi: true,
    printWidth: 100,
    ignorePatterns: [
      '**/drizzle/**',
      'pnpm-lock.yaml',
      '**/tests/vectors.json',
      // Provider documents a connector file pins by their SHA-256, byte for byte.
      'packages/connector-manifest/tests/fixtures/**',
      // Copies of Envoy's design files, kept byte for byte so they stay easy to compare.
      'packages/design/styles/**',
      'packages/design/tokens.json',
      'packages/design/src/brand.ts',
      'packages/design/src/brandIcons.ts',
      'packages/design/src/eyes.ts',
      'packages/design/src/assets.ts',
      // Envoy's contract, byte for byte, so a diff against Envoy shows only real changes.
      'contracts/openapi.json',
      'contracts/examples/**',
      'contracts/catalog/**',
      // Generated from it.
      'packages/contracts/src/openapi.ts',
      // Envoy's MCP App card, copied as it is, and its generated bundle.
      'packages/card/app/**',
      'packages/card/src/card.ts',
      // The web app's pages and Envoy's tests of them keep Envoy's formatting, and the generated bundle.
      'apps/web/app/**',
      'apps/web/tests/accounts.test.ts',
      'apps/web/tests/change.test.ts',
      'apps/web/tests/docs.test.ts',
      'apps/web/tests/search.test.ts',
      'apps/web/tests/catalog.*',
      'apps/web/src/generated/**',
      'apps/web/start/routeTree.gen.ts',
    ],
  },
  lint: {
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    plugins: ['typescript'],
    options: { typeAware: true, typeCheck: true },
    ignorePatterns: [
      '**/drizzle/**',
      '**/worker-configuration.d.ts',
      // Its own workspace, which lints itself after its own install (scripts/check.sh).
      'deploy/**',
      // A project outside the workspace, checked there against the packed packages (scripts/pack-check.ts).
      'scripts/pack-check/**',
      // These projects install and test the distribution outside the workspace.
      'templates/**',
      'packages/card/src/card.ts',
      'apps/web/tests/catalog.*',
      'apps/web/src/generated/**',
      'apps/web/start/routeTree.gen.ts',
    ],
    rules: {
      'vite-plus/prefer-vite-plus-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      // Portable packages run on Workers, Deno and Lambda alike: no Node built-ins.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message: 'Portable packages may not import Node built-ins; put it in an adapter.',
            },
          ],
        },
      ],
    },
    overrides: [
      {
        files: [
          'adapters/**',
          // Running on Node is this package's job.
          'packages/runtime-node/**',
          // Examples of a host of one's own, on Node.
          'examples/**',
          // Node-only tools: the live runner, E2E suite, card host and provider mock servers.
          'apps/e2e/**',
          'apps/live/**',
          'packages/card-host/**',
          'packages/mock-*/**',
          '**/scripts/**',
          '**/tests/**',
          '**/testing/**',
          '**/vite.config.ts',
          '**/drizzle.config.ts',
        ],
        rules: { 'no-restricted-imports': 'off', 'no-console': 'off' },
      },
    ],
  },
  test: {
    projects: ['packages/*', 'apps/*', 'adapters/*', 'examples/*'],
  },
  run: {
    cache: true,
  },
});
