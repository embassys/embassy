import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vite-plus/test';
import { postgresDialect, sqliteDialect } from '../src/dialect.ts';

const column = sql.raw('terms');

test('JSON keys are written into the SQL text only when they are plain names', () => {
  expect(
    new SQLiteSyncDialect().sqlToQuery(sqliteDialect.jsonFlag(column as never, 'then_owner')),
  ).toMatchObject({
    sql: "coalesce(json_extract(terms, '$.then_owner'), 0) = 1",
    params: [],
  });
  expect(
    new PgDialect().sqlToQuery(postgresDialect.jsonDrop(column as never, 'sealed')),
  ).toMatchObject({
    sql: "terms - 'sealed'",
    params: [],
  });
  expect(() => postgresDialect.jsonDrop(column as never, "x' or '1")).toThrow('Not a key');
});

test('values stay parameters', () => {
  expect(
    new PgDialect().sqlToQuery(postgresDialect.jsonSet(column as never, 'returned_fields', ['a'])),
  ).toMatchObject({ sql: 'terms || $1::jsonb', params: ['{"returned_fields":["a"]}'] });
  expect(
    new SQLiteSyncDialect().sqlToQuery(sqliteDialect.listHas(column as never, "x' or 1")),
  ).toMatchObject({
    sql: 'exists (select 1 from json_each(terms) where value = ?)',
    params: ["x' or 1"],
  });
});
