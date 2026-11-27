/**
 * libpq's `sslrootcert=<file>` (D63): the file's certificates become TLS
 * options, and the parameter never reaches postgres.js, which would send it to
 * the server as a setting.
 */
import { expect, test } from 'vite-plus/test';
import { withRootCertificate } from '../src/tls.ts';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

test('sslrootcert names the only certificate authorities the database may use', () => {
  const read = (path: string) => {
    expect(path).toBe('/app/certs/rds-global-bundle.pem');
    return PEM;
  };
  expect(
    withRootCertificate(
      'postgres://embassy_app@db.example.eu-north-1.rds.amazonaws.com:5432/embassy?sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem',
      read,
    ),
  ).toEqual({
    url: 'postgres://embassy_app@db.example.eu-north-1.rds.amazonaws.com:5432/embassy?sslmode=verify-full',
    ssl: { ca: PEM },
  });
  expect(
    withRootCertificate(
      'postgres://u@h/db?sslrootcert=%2Fapp%2Fcerts%2Frds-global-bundle.pem',
      read,
    ),
  ).toEqual({
    url: 'postgres://u@h/db',
    ssl: { ca: PEM },
  });
});

test('other connection strings are left to postgres.js', () => {
  const read = () => {
    throw new Error('not read');
  };
  for (const url of [
    'postgres://u:p@h/db',
    'postgres://u:p@h/db?sslmode=require',
    'postgres://u:p@h/db?sslmode=verify-full&sslrootcert=system',
  ])
    expect(withRootCertificate(url, read)).toEqual({ url });
});

test('a missing or empty certificate file stops the start with its path', () => {
  expect(() =>
    withRootCertificate('postgres://u@h/db?sslrootcert=/nope.pem', () => {
      throw new Error('ENOENT');
    }),
  ).toThrow('sslrootcert=/nope.pem');
  expect(() => withRootCertificate('postgres://u@h/db?sslrootcert=/empty.pem', () => '')).toThrow(
    'no PEM certificate',
  );
});

test('without a way to read files, an address naming one is refused rather than sent on', () => {
  expect(() => withRootCertificate('postgres://u@h/db?sslrootcert=/ca.pem', undefined)).toThrow(
    'cannot read',
  );
  expect(withRootCertificate('postgres://u@h/db?sslmode=verify-full', undefined)).toEqual({
    url: 'postgres://u@h/db?sslmode=verify-full',
  });
});
