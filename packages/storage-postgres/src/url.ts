/**
 * Splits a connection string into what postgres.js takes. A `host` query
 * parameter that is a folder, as in
 * `postgres://user:password@/db?host=/cloudsql/project:region:instance`
 * (libpq's form, and Cloud Run's for Cloud SQL), names a Unix socket folder;
 * postgres.js reads that only as an option, so it is moved there, and the
 * empty host in the address, which URL parsing refuses, is filled in.
 */
export function connection(url: string): { url: string; host?: string } {
  const at = url.indexOf('?');
  if (at < 0) return { url };
  const params = new URLSearchParams(url.slice(at + 1));
  const host = params.get('host');
  if (!host?.startsWith('/')) return { url };
  params.delete('host');
  const rest = params.toString();
  const address = url.slice(0, at).replace(/^([a-z]+:\/\/(?:[^@/]*@)?)\//i, '$1localhost/');
  return { url: address + (rest ? `?${rest}` : ''), host };
}
