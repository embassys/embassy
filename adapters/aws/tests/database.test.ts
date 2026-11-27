/**
 * The cluster's address comes from the template's settings, and every new
 * connection gets a fresh IAM token.
 */
import { expect, test } from 'vite-plus/test';
import { clusterFromEnv, clusterUrl, tokenPassword } from '../src/database.ts';

test('the template settings name the cluster; user and database default to postgres', () => {
  const cluster = clusterFromEnv({
    DATABASE_HOST: 'db.cluster-x.eu-north-1.rds.amazonaws.com',
    DATABASE_REGION: 'eu-north-1',
  });
  expect(cluster).toEqual({
    host: 'db.cluster-x.eu-north-1.rds.amazonaws.com',
    region: 'eu-north-1',
    user: 'postgres',
    database: 'postgres',
  });
  expect(clusterUrl(cluster!)).toBe(
    'postgres://postgres@db.cluster-x.eu-north-1.rds.amazonaws.com:5432/postgres?sslmode=verify-full',
  );
});

test('without a host there is no cluster', () => {
  expect(clusterFromEnv({ DATABASE_REGION: 'eu-north-1' })).toBeNull();
  expect(clusterFromEnv({ DATABASE_HOST: 'db.example' })).toBeNull();
});

test('each connection asks the signer for a new token', async () => {
  let calls = 0;
  const signer = { getAuthToken: async () => `token-${(calls += 1)}` };
  const password = tokenPassword(
    { host: 'db.example', region: 'eu-north-1', user: 'postgres', database: 'postgres' },
    signer as never,
  );
  expect(await password()).toBe('token-1');
  expect(await password()).toBe('token-2');
});
