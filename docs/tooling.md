# Tooling

Status: current. Last reviewed: 2026-11-28.

The repository is a pnpm workspace driven by Vite+ (`vp`), which bundles Vite, Vitest, Oxlint, Oxfmt, type checking and tsdown (`vp pack`) behind one command. Inside the workspace packages are TypeScript source; [packed](#packages-outside-the-workspace), the public ones install anywhere like any npm package.

## Behavior

- **Node and pnpm.** Node 24 (`.nvmrc`; at least 22.18 for running `.ts` scripts directly). pnpm is pinned in `package.json` `devEngines` and downloaded on demand. Run tools through pnpm (`pnpm exec vp …`); a bare `npx vp` fails the pnpm engine check.
- **Versions.** Every dependency version lives once in the `catalog` of `pnpm-workspace.yaml`, pinned exactly. Packages refer to `catalog:`. Workspace packages use `workspace:*`.
- **One config.** The root `vite.config.ts` holds lint, format and test settings for the whole workspace. `vp check` runs format, lint (type-aware, with type checking) across every package; `vp check --fix` fixes what it can. `vp test` runs every package's tests as Vitest projects.
- **TypeScript.** `tsconfig.base.json` is strict, with `noUncheckedIndexedAccess`, `verbatimModuleSyntax` and `erasableSyntaxOnly` (no enums, namespaces or constructor parameter properties) so Node can run the source without a build. Inside the workspace packages are consumed as TypeScript source: tests, adapters and scripts run it directly, with no build step.
- **Package shape.** ESM only, `.ts` import extensions, `exports` pointing at the source (`src/index.ts`). Each entry lists what it exports by name; none re-exports a whole module (`export *`), so nothing becomes public by accident (D123).
- **Cloudflare.** The adapter uses the Cloudflare Vite plugin for `vp dev` and `vp build`, Wrangler for deploys, and `@cloudflare/vitest-plugin` to run its tests inside workerd.
- **Database.** Drizzle ORM with one schema per storage backend, and drizzle-kit to generate migrations. Each backend's `auth-schema` script runs the Better Auth CLI to regenerate its `src/schema/auth.ts`. See [Storage](storage.md#changing-the-schema).

### Packages outside the workspace

The only npm package is `@embassys/server`. The workspace packages stay private. Install a specific release with `npm install --save-exact @embassys/server@X.Y.Z`. A single archive includes the server, web app, built-in connectors and all supported runtimes. The connector SDK stays internal.

| Import under `@embassys/server`                         | Purpose                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| root, `/catalog`, `/client-contract`                    | Server, catalog and client contract                                             |
| `/node`                                                 | HTTP handler, PostgreSQL startup, setup and worker                              |
| `/storage`, `/storage/contract`                         | Storage interfaces and tests                                                    |
| `/postgres`, `/postgres/schema`, `/postgres/migrations` | PostgreSQL and the URL of the bundled drizzle directory                         |
| `/cloudflare`, `/d1`, `/d1/schema`                      | Worker and D1. Point Wrangler at `node_modules/@embassys/server/migrations/d1`. |
| `/testing`, `/postgres/testing`                         | Server fixtures and a PGlite harness                                            |

Install optional peers for tests as needed. Worker types come from Cloudflare. Build from the workspace with `bash scripts/pack.sh`. The bundler emits JavaScript and declarations, resolves dependency versions from the catalog and rejects undeclared external imports. The build includes both migration trees. The installed archive test runs in an isolated host and exercises setup with PGlite. See [Releasing](../CONTRIBUTING.md#releasing).

### Publishing and installing

Stable versions use npm's public registry. The template lockfiles pin the tarball by integrity. Before packing, `scripts/pack.sh` sets file permissions to `0600` inside its temporary directory because npm includes them in the archive. The build check compares archives made with umasks `022` and `077` byte for byte. Always run template tests against the exact archive that will be published.

## Sources

- `package.json`, `pnpm-workspace.yaml`, `vite.config.ts`, `tsconfig.base.json`
- `scripts/build-package.ts`, `scripts/pack.sh`, `scripts/pack-check.ts`, `scripts/pack-check/`, `scripts/publish.sh`, the template lockfiles
- `adapters/cloudflare/vite.config.ts`, `adapters/vercel/vite.config.ts`, `adapters/netlify/vite.config.ts`, `adapters/node/vite.config.ts`, `adapters/aws/vite.config.ts`, `packages/runtime-node/vite.config.ts`, `deploy/aws-ecs/vite.config.ts`
- [Vite+](https://viteplus.dev/)
- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

## Related pages

- [Testing](testing.md)
- [Decisions](decisions.md)
