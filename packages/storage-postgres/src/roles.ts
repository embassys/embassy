/**
 * A database role for the server that cannot change the schema. A host that
 * can run a step with the database owner's credentials before the server
 * starts (the AWS ECS target does, D63) applies the migrations as the owner,
 * then gives the server its own login role with only what `Storage` needs:
 * reading and writing rows. The server cannot create, alter or drop tables or
 * triggers, so it cannot remove the trigger that keeps `audit_events`
 * append-only, and it has no UPDATE or DELETE on that table either.
 *
 * Portable: hashing uses WebCrypto, and the statements are plain SQL.
 */

/** Tables the server may only add rows to and read. */
export const APPEND_ONLY_TABLES = ['audit_events'] as const;

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** Refuses a role name that would need quoting, so it can be written into SQL as it is. */
export function checkRoleName(role: string): string {
  if (!IDENTIFIER.test(role))
    throw new Error(
      `The role name must be lowercase letters, digits and underscores, starting with a letter: ${JSON.stringify(role)}`,
    );
  return role;
}

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

async function hmac(
  key: Uint8Array<ArrayBuffer>,
  message: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(message)));
}

export interface ScramKeys {
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
  storedKey: Uint8Array<ArrayBuffer>;
  serverKey: Uint8Array<ArrayBuffer>;
}

/** SCRAM-SHA-256's stored and server keys for a password (RFC 5802, RFC 7677). */
export async function scramKeys(
  password: string,
  salt: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(16)),
  iterations = 4096,
): Promise<ScramKeys> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const salted = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      material,
      256,
    ),
  );
  const clientKey = await hmac(salted, 'Client Key');
  const storedKey = new Uint8Array(await crypto.subtle.digest('SHA-256', clientKey));
  const serverKey = await hmac(salted, 'Server Key');
  return { salt, iterations, storedKey, serverKey };
}

/**
 * The password as Postgres stores it (`SCRAM-SHA-256$<iterations>:<salt>$<stored key>:<server key>`).
 * Setting a role's password to this string means the password itself never
 * reaches the database server, its statement log or its statistics.
 */
export async function scramVerifier(password: string): Promise<string> {
  if (!password) throw new Error('The role needs a password');
  if (!/^[\x20-\x7e]+$/.test(password))
    throw new Error('The role password must be printable ASCII');
  const { salt, iterations, storedKey, serverKey } = await scramKeys(password);
  return `SCRAM-SHA-256$${iterations}:${base64(salt)}$${base64(storedKey)}:${base64(serverKey)}`;
}

/**
 * The statements that create or update the server's role and give it exactly
 * the rights it needs on every table there is now. Run them as the owner of
 * the tables, after the migrations, each time: a later migration's new tables
 * get their grants on the next run.
 */
export function appRoleStatements({
  role,
  verifier,
  database,
}: {
  role: string;
  /** From `scramVerifier`. */
  verifier: string;
  database: string;
}): string[] {
  checkRoleName(role);
  if (!/^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(verifier))
    throw new Error('The verifier must come from scramVerifier');
  const db = `"${database.replaceAll('"', '""')}"`;
  const appendOnly = APPEND_ONLY_TABLES.map((table) => `"${table}"`).join(', ');
  const options = `LOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${verifier}'`;
  return [
    // CREATE ROLE has no IF NOT EXISTS. Only a superuser may name SUPERUSER,
    // REPLICATION or BYPASSRLS in ALTER ROLE, even to turn them off, and the
    // owner on a managed database (RDS's master user) is not one: they are
    // set when the role is made, and a role made by a non-superuser cannot
    // have them anyway.
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} NOSUPERUSER NOREPLICATION NOBYPASSRLS ${options};
  ELSE
    ALTER ROLE ${role} ${options};
  END IF;
END $$`,
    // Nobody but the owner creates objects in the schema (the default since Postgres 15).
    'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
    `REVOKE ALL ON DATABASE ${db} FROM PUBLIC`,
    `GRANT CONNECT ON DATABASE ${db} TO ${role}`,
    `GRANT USAGE ON SCHEMA public TO ${role}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
    `REVOKE UPDATE, DELETE, TRUNCATE ON ${appendOnly} FROM ${role}`,
    // The server checks on start that every migration was applied (`migratePostgres`).
    'CREATE SCHEMA IF NOT EXISTS drizzle',
    `GRANT USAGE ON SCHEMA drizzle TO ${role}`,
    `GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO ${role}`,
  ];
}
