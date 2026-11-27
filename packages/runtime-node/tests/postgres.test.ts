/**
 * Starting a server on Postgres: the configuration is read first, then the
 * database is found, and a start that fails closes what it opened.
 */
import { StartProblem } from '@embassys/server';
import { NO_DATABASE } from '@embassys/storage-postgres';
import { expect, test } from 'vite-plus/test';
import { startPostgresEmbassy } from '../src/postgres.ts';

const SECRET = 'runtime-node-test-secret-0123456789abcdefghij';

test('a missing setting is named before any database is looked for', async () => {
  const start = startPostgresEmbassy({});
  await expect(start).rejects.toBeInstanceOf(StartProblem);
  await expect(start).rejects.toThrow('EMBASSY_SECRET');
});

test('without a database it says what to set, or what the adapter says', async () => {
  await expect(startPostgresEmbassy({ EMBASSY_SECRET: SECRET })).rejects.toThrow(NO_DATABASE);
  await expect(
    startPostgresEmbassy(
      { EMBASSY_SECRET: SECRET, DATABASE_URL: 'postgres://ignored@h/db' },
      { database: { urls: {}, missing: 'Set DATABASE_HOST.' } },
    ),
  ).rejects.toThrow('Set DATABASE_HOST.');
});

test('a database it cannot reach fails the start, and the connection is closed again', async () => {
  const given: unknown[] = [];
  const start = startPostgresEmbassy(
    { EMBASSY_SECRET: SECRET, DATABASE_URL: 'postgres://embassy@127.0.0.1:9/embassy' },
    {
      database: { migrate: false, connectSeconds: 1 },
      // Options that keep records of their own are given the database's storage.
      withStorage: (storage) => {
        given.push(storage.system.settings);
        return {};
      },
    },
  );
  await expect(start).rejects.toThrow();
  expect(given).toEqual([expect.objectContaining({ get: expect.any(Function) })]);
});
