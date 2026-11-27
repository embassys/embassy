/**
 * Better Auth as the server sets it up, for Better Auth's CLI alone: each
 * storage backend's `auth-schema` script reads it to write the tables. The
 * server never uses it; it uses `createAuth` (D118).
 */
export { betterAuthFor } from './auth.ts';
