import { expect, test } from 'vite-plus/test';
import { connection } from '../src/url.ts';

test('a socket folder in the host parameter becomes the host option', () => {
  expect(connection('postgres://u:p@/embassy?host=/cloudsql/proj:us-central1:db')).toEqual({
    url: 'postgres://u:p@localhost/embassy',
    host: '/cloudsql/proj:us-central1:db',
  });
  expect(connection('postgres://u:p@/embassy?sslmode=disable&host=%2Fsock')).toEqual({
    url: 'postgres://u:p@localhost/embassy?sslmode=disable',
    host: '/sock',
  });
  expect(connection('postgresql:///embassy?host=/sock')).toEqual({
    url: 'postgresql://localhost/embassy',
    host: '/sock',
  });
});

test('other connection strings are left as they are', () => {
  for (const url of [
    'postgres://u:p@db.example.com:5432/embassy',
    'postgres://u:p@db.example.com/embassy?sslmode=require',
    'postgres://u:p@db.example.com/embassy?host=db2.example.com',
  ]) {
    expect(connection(url)).toEqual({ url });
  }
});
