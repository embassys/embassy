#!/usr/bin/env bash
# Builds and packs every public package (each one whose package.json is not
# `private`) into installable tarballs in one folder, `packed/` by default:
# each package's `prepack` builds its `dist/` (scripts/build-package.ts), and
# pnpm writes its `publishConfig.exports` and resolves `workspace:` and
# `catalog:` versions in the packed manifest. Nothing is published.
#
#   bash scripts/pack.sh [folder]
#
# Install them anywhere with plain pnpm, as scripts/pack-check.ts does
# (CONTRIBUTING.md, "Releasing").
set -euo pipefail
cd "$(dirname "$0")/.."

out="$(mkdir -p "${1:-packed}" && cd "${1:-packed}" && pwd)"
rm -f "$out"/embassys-*.tgz

OUT="$out" node --input-type=module -e '
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const out = process.env.OUT;
const targets = [];
for (const group of ["apps", "packages"]) {
  for (const name of (await readdir(group)).sort()) {
    const dir = join(group, name);
    try {
      const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      if (pkg.private !== true) targets.push({ dir, name: pkg.name });
    } catch {}
  }
}
const concurrency = Math.max(2, Math.min(6, targets.length));
let next = 0;
const results = await Promise.allSettled(
  Array.from({ length: concurrency }, async () => {
    while (next < targets.length) {
      const target = targets[next++];
      await exec("pnpm", ["pack", "--pack-destination", out], { cwd: target.dir });
      console.log(`packed ${target.name}`);
    }
  }),
);
const failed = results.find((r) => r.status === "rejected");
if (failed) throw failed.reason;
'
