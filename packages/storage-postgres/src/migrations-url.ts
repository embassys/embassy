/**
 * `@embassys/storage-postgres/migrations`: where this package's migrations
 * (`drizzle/`) are, for a deployment's build that copies them beside its
 * bundle, as `@embassys/runtime-node`'s `bundledMigrations()` expects, or for
 * `migratePostgres` run from the installed package. Read it unbundled, from
 * a build script: a bundle has its own `import.meta.url`.
 */
export const migrationsUrl: URL = new URL('../drizzle/', import.meta.url);
