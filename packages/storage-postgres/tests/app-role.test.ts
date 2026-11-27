/**
 * The server's own role (D63): every storage operation works with only the
 * rights `appRoleStatements` gives, and the role cannot change the schema or
 * the audit trail.
 */
import { storageContract } from '@embassys/storage/contract';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vite-plus/test';
import { appRoleStatements, checkRoleName, scramKeys, scramVerifier } from '../src/roles.ts';
import { testStorage } from '../testing/index.ts';

const ROLE = 'embassy_app';

/** Rows of a query on PGlite, whose results carry them in `rows`. */
function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

storageContract('postgres as the server role', () => testStorage({ role: ROLE }));

test('the server role cannot change the schema or the audit trail', async () => {
  const harness = await testStorage({ role: ROLE });
  const { db, storage } = harness;
  try {
    const who = await db.execute(sql`select current_user as name`);
    expect(rows(who)).toEqual([{ name: ROLE }]);
    await storage.system.audit.record({
      actorType: 'system',
      actorId: null,
      action: 'identity.linked',
      subjectType: 'user',
      subjectId: 'u-1',
    });
    for (const statement of [
      'drop trigger audit_events_append_only on audit_events',
      'alter table audit_events disable trigger audit_events_append_only',
      'drop function audit_events_append_only() cascade',
      'create or replace function audit_events_append_only() returns trigger language plpgsql as $$ begin return old; end $$',
      'drop table audit_events',
      'truncate audit_events',
      "update audit_events set action = 'x'",
      'delete from audit_events',
      'create table extra (id int)',
      'alter table "user" add column extra text',
      'create schema extra',
      'create role other',
      "insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', 1)",
    ])
      await expect(db.execute(sql.raw(statement)), statement).rejects.toThrow();
    expect(await storage.system.audit.list({ limit: 10 })).toMatchObject([
      { action: 'identity.linked' },
    ]);
    // What the server reads on start to see that every migration is applied.
    const applied = await db.execute(
      sql`select max(created_at)::text as at from drizzle.__drizzle_migrations`,
    );
    expect(Number(rows<{ at: string | null }>(applied)[0]?.at)).toBeGreaterThan(0);
  } finally {
    await harness.close();
  }
}, 60_000);

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const b64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));

test('the role password is stored as a SCRAM verifier (RFC 7677 test vector)', async () => {
  // RFC 7677 section 3: user "user", password "pencil".
  const { storedKey, serverKey } = await scramKeys(
    'pencil',
    bytes('W22ZaJ0SNY7soEsUEjb6gQ=='),
    4096,
  );
  const authMessage =
    'n=user,r=rOprNGfwEbeRWgbNEkqO,' +
    'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,' +
    'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  const sign = async (key: Uint8Array<ArrayBuffer>) =>
    new Uint8Array(
      await crypto.subtle.sign(
        'HMAC',
        await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, [
          'sign',
        ]),
        new TextEncoder().encode(authMessage),
      ),
    );
  expect(b64(await sign(serverKey))).toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  // The client's proof XOR its signature is the client key, whose hash is the stored key.
  const proof = bytes('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=');
  const signature = await sign(storedKey);
  const clientKey = proof.map((byte, i) => byte ^ signature[i]!);
  expect(b64(new Uint8Array(await crypto.subtle.digest('SHA-256', clientKey)))).toBe(
    b64(storedKey),
  );

  const verifier = await scramVerifier('pencil');
  expect(verifier).toMatch(
    /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/,
  );
  expect(verifier).not.toContain('pencil');
});

test('role names and verifiers that would need quoting are refused', async () => {
  for (const role of ['', 'App', 'a-b', 'a;drop', '1abc', 'a"b', "a'b"])
    expect(() => checkRoleName(role), role).toThrow();
  expect(() =>
    appRoleStatements({ role: 'ok', verifier: "x'; drop table t; --", database: 'd' }),
  ).toThrow();
  await expect(scramVerifier('')).rejects.toThrow();
  await expect(scramVerifier('naïve')).rejects.toThrow();
});

test('an owner that is not a superuser, as on RDS, makes the role and prepares it again', async () => {
  const harness = await testStorage();
  const { db } = harness;
  try {
    // RDS's master user: may create roles and databases, but is no superuser.
    await db.execute(sql.raw('create role rds_owner login createrole createdb nosuperuser'));
    await db.execute(sql.raw('set role rds_owner'));
    const [role] = appRoleStatements({
      role: 'second_app',
      verifier: await scramVerifier('a-password-long-enough-1'),
      database: 'postgres',
    });
    await db.execute(sql.raw(role!));
    // The second setup alters the role it made, which a superuser-only option would refuse.
    await db.execute(sql.raw(role!));
    const made = await db.execute(
      sql`select rolsuper, rolreplication, rolbypassrls, rolcanlogin from pg_roles where rolname = 'second_app'`,
    );
    expect(rows(made)).toEqual([
      { rolsuper: false, rolreplication: false, rolbypassrls: false, rolcanlogin: true },
    ]);
  } finally {
    await harness.close();
  }
}, 60_000);
