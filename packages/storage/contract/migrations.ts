/**
 * What in one migration the previous release could not run on (D179): servers
 * update by themselves and roll back by deploying the previous release, whose
 * code then runs on the new schema. So a migration only adds: a table, an
 * index, or a column the previous release's writes can leave out (nullable,
 * or with a default). Dropping or renaming a table or column, changing a
 * column, and a new required column without a default all break it; a column
 * is dropped a release after the code stopped using it.
 */
export function migrationProblems(sql: string): string[] {
  const statements = sql
    .split('--> statement-breakpoint')
    .map((s) => s.replace(/--.*$/gm, '').trim())
    .filter(Boolean);
  const problems: string[] = [];
  for (const statement of statements) {
    const line = statement.replace(/\s+/g, ' ');
    if (/\bDROP (TABLE|COLUMN)\b/i.test(line)) problems.push(`drops: ${line}`);
    else if (/\bRENAME\b/i.test(line)) problems.push(`renames: ${line}`);
    else if (/\bALTER COLUMN\b/i.test(line)) problems.push(`changes a column: ${line}`);
    else if (
      /\bADD COLUMN\b/i.test(line) &&
      /\bNOT NULL\b/i.test(line) &&
      !/\bDEFAULT\b/i.test(line)
    )
      problems.push(`adds a required column without a default: ${line}`);
  }
  return problems;
}

/**
 * Each migration, by its name (`NNNN_name`), from number `from` on with what
 * the previous release could not run on, leaving out the ones `allowed`
 * names with the reason the break is safe.
 */
export function migrationsThatBreak(
  migrations: readonly { name: string; sql: string }[],
  from: number,
  allowed: Readonly<Record<string, string>> = {},
): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const { name, sql } of migrations) {
    if (Number(name.slice(0, 4)) < from || name in allowed) continue;
    const problems = migrationProblems(sql);
    if (problems.length) found[name] = problems;
  }
  return found;
}
