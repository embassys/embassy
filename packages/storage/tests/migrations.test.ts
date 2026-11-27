/** What a migration may do so the previous release still runs on it (D179). */
import { describe, expect, test } from 'vite-plus/test';
import { migrationProblems, migrationsThatBreak } from '../contract/migrations.ts';

describe('migrations only add (D179)', () => {
  test('new tables, indexes and columns the previous release may leave out pass', () => {
    expect(
      migrationProblems(`CREATE TABLE "a" ("id" text PRIMARY KEY NOT NULL);--> statement-breakpoint
CREATE INDEX "a_id" ON "a" ("id");--> statement-breakpoint
ALTER TABLE "a" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "a" ADD COLUMN "count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP INDEX "a_old";`),
    ).toEqual([]);
  });

  test('drops, renames, column changes and required columns without a default fail', () => {
    const problems = migrationProblems(`DROP TABLE "a";--> statement-breakpoint
ALTER TABLE "b" DROP COLUMN "c";--> statement-breakpoint
ALTER TABLE "__new_b" RENAME TO "b";--> statement-breakpoint
ALTER TABLE "b" ALTER COLUMN "d" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "b" ADD COLUMN "e" text NOT NULL;`);
    expect(problems.map((p) => p.split(':')[0])).toEqual([
      'drops',
      'drops',
      'renames',
      'changes a column',
      'adds a required column without a default',
    ]);
  });

  test('earlier migrations and allowed ones are left out', () => {
    const drop = 'DROP TABLE "a";';
    expect(
      migrationsThatBreak(
        [
          { name: '0012_old', sql: drop },
          { name: '0030_allowed', sql: drop },
          { name: '0031_new', sql: drop },
        ],
        30,
        { '0030_allowed': 'the previous release stopped reading it' },
      ),
    ).toEqual({ '0031_new': ['drops: DROP TABLE "a";'] });
  });
});
