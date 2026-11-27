/**
 * libpq's `sslrootcert=<file>` in a connection string: the certificate
 * authorities the database's certificate must chain to, such as AWS's RDS
 * bundle that the Docker image carries (D63). postgres.js knows only
 * `sslrootcert=system`, and would send any other value to the server as a
 * setting, which fails the connection. `openPostgres` and `migratePostgres`
 * take it out of the address and hand the file's certificates to TLS: the
 * certificate is then checked against those authorities only, and its name
 * against the host, whatever `sslmode` says.
 *
 * Portable: the adapter, which runs where files are, passes `readFile`.
 */
export type ReadFile = (path: string) => string;

export function withRootCertificate(
  url: string,
  readFile: ReadFile | undefined,
): { url: string; ssl?: { ca: string } } {
  const at = url.indexOf('?');
  if (at < 0) return { url };
  const params = new URLSearchParams(url.slice(at + 1));
  const path = params.get('sslrootcert');
  if (!path || path === 'system') return { url };
  if (!readFile) throw new Error(`sslrootcert=${path} names a file, which this host cannot read`);
  params.delete('sslrootcert');
  let ca: string;
  try {
    ca = readFile(path);
  } catch {
    throw new Error(`Cannot read the database's certificate authorities: sslrootcert=${path}`);
  }
  if (!ca.includes('-----BEGIN CERTIFICATE-----'))
    throw new Error(`sslrootcert=${path} holds no PEM certificate`);
  const rest = params.toString();
  return { url: url.slice(0, at) + (rest ? `?${rest}` : ''), ssl: { ca } };
}
