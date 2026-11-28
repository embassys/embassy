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

Twenty packages are public (D122); the rest stay `private` (adapters, `@embassys/live`, `@embassys/card-host`, the example host and the AWS ECS app):

| Package                                                                                                                                                                | Subpaths                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `@embassys/server`                                                                                                                                                     | `.`, `./catalog`, `./client-contract`, `./testing`                                                                                      |
| `@embassys/runtime-node`                                                                                                                                               | `.`                                                                                                                                     |
| `@embassys/web`                                                                                                                                                        | `.`, `./build`, `./app` and `./router` (source, for a deployment's own web build)                                                       |
| `@embassys/storage`                                                                                                                                                    | `.`, `./contract`                                                                                                                       |
| `@embassys/storage-sql`                                                                                                                                                | `.`, `./ids`                                                                                                                            |
| `@embassys/storage-postgres`                                                                                                                                           | `.`, `./schema`, `./testing`, `./migrations`; ships `drizzle/`                                                                          |
| `@embassys/storage-d1`                                                                                                                                                 | `.`, `./schema`; ships `drizzle/` (Wrangler's `migrations_dir`)                                                                         |
| `@embassys/connector-sdk`                                                                                                                                              | `.`, `./testing`                                                                                                                        |
| `@embassys/connector-google`, `@embassys/connector-microsoft`, `@embassys/connector-todoist`, `@embassys/connector-device`, `@embassys/connector-manifest`             | `.`                                                                                                                                     |
| `@embassys/core`, `@embassys/auth` (and `./schema`), `@embassys/mcp`, `@embassys/central`, `@embassys/mail`, `@embassys/card`, `@embassys/contracts`, `@embassys/keys` | `.`                                                                                                                                     |
| `@embassys/design`                                                                                                                                                     | `.`, `./brand`, `./eyes`, `./brandIcons`, `./wordmark`, `./tokens.json`; ships `styles/`, `fonts/` (with their OFL licences) and `art/` |

- **Version.** Every public package has the root `package.json`'s version (0.1.0); the build refuses another.
- **Build.** `scripts/build-package.ts`, each public package's `prepack` script, builds every entry `publishConfig.exports` names with tsdown (`vite-plus/pack`) into `dist/`: ESM JavaScript and `.d.ts`, relative imports bundled (the catalog's JSON from `contracts/` included), every package import left as an import. Declarations are made from the entries and what they import, through a `tsconfig.pack.json` the build writes beside the package's `tsconfig.json` and deletes after: with the package's own config, TypeScript 7 also wrote a `.d.ts` beside every file of another package a test imports by a relative path, which left the working tree changed and stopped `publish.sh`. An import of a package the manifest does not depend on, in the code or the declarations, fails the build, as do an entry with `export *` and `exports` and `publishConfig.exports` that name different subpaths. The root `LICENSE` goes into `dist/`.
- **Manifest.** In the workspace `exports` name the source. `publishConfig.exports` names `{ types, import }` in `dist/`, and pnpm writes it over `exports` when packing, resolving `workspace:` and `catalog:` versions to the exact ones. `files` is `dist/` and the assets above. What a subpath needs only for tests is an optional peer dependency: Vite+ for `@embassys/storage/contract`, `@embassys/connector-sdk/testing` and `@embassys/web/build`, PGlite for `@embassys/storage-postgres/testing`.
- **The web app's source.** `@embassys/web/app` and `@embassys/web/router` are the app's TypeScript source (with declarations in `dist/`), and the package ships `app/` and `start/`: a deployment's own build compiles them with the app's pages, so both use one copy of the session and the router. `buildWebApp` bundles every `@embassys/*` import into the build's `server.js`, from the workspace or installed ([Web app and design](web-app.md#a-deployments-own-build)).
- **Pack.** `bash scripts/pack.sh [folder]` packs every package whose manifest is not `private` into `packed/` (ignored by git) or the folder given: `embassys-<name>-<version>.tgz`.
- **Check.** `node scripts/pack-check.ts` (a step of `scripts/check.sh`) packs them into a temporary folder outside the repository and installs the tarballs into a throwaway project with plain `pnpm install`, every `@embassys/*` package resolved to its tarball by `overrides`. There it imports every subpath in Node, builds a deployment's own web app with the installed `buildWebApp`, type-checks a host and that app against the installed declarations (`nodenext` and `bundler` resolution, library checks on, errors inside other libraries' declarations counted only), and runs the host: `createEmbassy` on PGlite with that web app, set up by its admin, rendering a page of the deployment's own (`scripts/pack-check/`). It starts nothing on a port; it needs the registry for the packages' own dependencies.

### Publishing and installing

Every workspace package, public or private, is in the `@embassys` scope (D126): GitHub Packages takes an npm package only under the scope of the account that owns the repository, the organization `embassys`, and npm can take the same scope later. The product is still Embassy; wire identifiers, cookie names, `EMBASSY_*` variables, database names and cache key prefixes keep `embassy`.

- **Registry.** Each public package's `publishConfig` names `"registry": "https://npm.pkg.github.com"` beside its `exports`, and `repository` names `github.com/embassys/embassy` with the package's `directory`.
- **Publish.** `NODE_AUTH_TOKEN=$(gh auth token) bash scripts/publish.sh` publishes every public package at the root version with `pnpm publish -r --access restricted` (each `prepack` builds it, as for packing). The token is a GitHub token with `write:packages` (`gh auth refresh -s write:packages` adds it to gh's); the script hands it to pnpm through a temporary npmrc that names the variable, never its value. It refuses when the working tree has changes, HEAD is not on `origin/main`, a package's version differs from the root's, the token lacks `write:packages`, or a package is already published at that version. `--dry-run` reports each refusal, builds and packs every package with `pnpm publish --dry-run`, uploads nothing and exits non-zero when a real run would refuse. The steps of a release are in [CONTRIBUTING](../CONTRIBUTING.md#releasing).
- **Install.** A project that installs the packages from GitHub Packages needs a GitHub token with `read:packages` in `NODE_AUTH_TOKEN` (GitHub Packages asks for one even for a public package) and an `.npmrc` beside its `package.json`:

  ```ini
  @embassys:registry=https://npm.pkg.github.com
  //npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
  ```

  Then `pnpm add @embassys/server @embassys/runtime-node` and the rest as usual; the packages' dependencies on each other resolve from the same registry.

## Known limits and open questions

- Changesets and Renovate are planned but not set up.
- No release has been published yet, and nothing in the repository shows whether one has: check the organization's packages on GitHub. Until one is, an integrator installs tarballs (`file:`), with `overrides` pointing every `@embassys/*` package at its tarball, as the check does.
- `scripts/publish.sh` has run only with `--dry-run`. A real run's upload, and an install from GitHub Packages, have not been exercised.
- `@embassys/storage-d1`'s declarations use Cloudflare's `D1Database` global: a project type-checking them needs `@cloudflare/workers-types`.
- Vite+ is young; if a bundled tool lags, the fallback is to call that tool directly from the same config.

## Sources

- `package.json`, `pnpm-workspace.yaml`, `vite.config.ts`, `tsconfig.base.json`
- `scripts/build-package.ts`, `scripts/pack.sh`, `scripts/pack-check.ts`, `scripts/pack-check/`, `scripts/publish.sh`, each public package's `publishConfig`
- `adapters/cloudflare/vite.config.ts`, `adapters/vercel/vite.config.ts`, `adapters/netlify/vite.config.ts`, `adapters/node/vite.config.ts`, `adapters/aws/vite.config.ts`, `packages/runtime-node/vite.config.ts`, `deploy/aws-ecs/vite.config.ts`
- [Vite+](https://viteplus.dev/)
- [Working with the npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry) (GitHub Packages)

## Related pages

- [Testing](testing.md)
- [Decisions](decisions.md)
