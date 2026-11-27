/**
 * The schema has every table the shared implementation uses, column for
 * column (D128): the same SQL names, nullability and types, and nothing it
 * needs on insert that the shared code may leave out. `vp check` checks it;
 * `sqlSchema(schema)` in `src/storage.ts` refuses to compile otherwise too.
 */
import type { SchemaMismatch } from '@embassys/storage-sql';
import { expectTypeOf, test } from 'vite-plus/test';
import type * as schema from '../src/schema/index.ts';

test('the schema has the shared tables, column for column', () => {
  expectTypeOf<SchemaMismatch<typeof schema>>().toBeNever();
});
