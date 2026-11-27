import { readdir, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vite-plus/test';
import { connectionInsert } from '../src/targets/cloudflare.ts';
import { inlineSql } from '../src/targets/target.ts';

const migrations = new URL('../../../packages/storage-d1/drizzle/', import.meta.url);

async function migrated(): Promise<DatabaseSync> {
  const db = new DatabaseSync(':memory:');
  for (const file of (await readdir(migrations)).filter((f) => f.endsWith('.sql')).sort()) {
    const text = await readFile(new URL(file, migrations), 'utf8');
    for (const statement of text.split('--> statement-breakpoint')) {
      if (statement.trim()) db.exec(statement);
    }
  }
  return db;
}

describe('inlineSql', () => {
  it('writes values as literals and escapes quotes', () => {
    expect(inlineSql('insert into t values (?, ?, ?, ?)', ["O'Brien", 3, null, true])).toBe(
      "insert into t values ('O''Brien', 3, NULL, 1)",
    );
  });

  it('refuses mismatched parameters and unknown types', () => {
    expect(() => inlineSql('select ?', [])).toThrow(/more placeholders/);
    expect(() => inlineSql('select 1', [1])).toThrow(/more parameters/);
    expect(() => inlineSql('select ?', [{}])).toThrow(/cannot write object/);
  });
});

describe('connectionInsert', () => {
  it('inserts a row the D1 schema accepts', async () => {
    const db = await migrated();
    db.prepare(
      "insert into user (id, name, email, email_verified, created_at, updated_at) values ('owner-1', 'Owner', 'owner@example.com', 1, 0, 0)",
    ).run();
    const expiresAt = new Date('2026-10-17T12:00:00Z');
    db.exec(
      connectionInsert({
        ownerId: 'owner-1',
        connector: 'google',
        subject: "o'neil@example.com",
        label: "o'neil@example.com",
        scopes: ['openid', 'https://www.googleapis.com/auth/calendar.readonly'],
        accessToken: 'sealed-access',
        refreshToken: 'sealed-refresh',
        expiresAt,
      }),
    );
    const row = db.prepare('select * from connections').get() as Record<string, unknown>;
    expect(row).toMatchObject({
      owner_id: 'owner-1',
      subject: "o'neil@example.com",
      access_token: 'sealed-access',
      refresh_token: 'sealed-refresh',
      expires_at: expiresAt.getTime(),
      status: 'active',
    });
    expect(JSON.parse(String(row.scopes))).toHaveLength(2);
  });
});
