/**
 * Repository architecture and workspace invariants enforced by tests instead of
 * prose alone: TypeScript-only source, pinned workspace catalog dependencies,
 * platform-neutral boundaries, connector isolation, and valid Markdown links.
 */
import { describe, expect, test } from 'vite-plus/test';
import { exists, isFolder, list, readText } from './security/files.ts';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.output',
  '.vercel',
  '.wrangler',
  'cdk.out',
  'cdk.out.full',
  'test-results',
]);

/** Every file under `start` (empty string for repo root), skipping build/vendor folders. */
function walkFiles(start = ''): string[] {
  const found: string[] = [];
  const visit = (dir: string) => {
    for (const name of list(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const path = dir ? `${dir}/${name}` : name;
      if (isFolder(path)) visit(path);
      else found.push(path);
    }
  };
  visit(start);
  return found.sort();
}

function workspacePackageJsonPaths(): string[] {
  const paths = ['package.json'];
  for (const group of ['apps', 'packages', 'adapters', 'examples']) {
    if (!exists(group)) continue;
    for (const name of list(group).sort()) {
      const manifest = `${group}/${name}/package.json`;
      if (exists(manifest)) paths.push(manifest);
    }
  }
  return paths;
}

interface PackageManifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const PROVIDER_SDK = /^(@aws-sdk\/|@cloudflare\/|@vercel\/|@netlify\/|wrangler$)/;
const CONNECTOR_INFRA = new Set(['connector-sdk', 'connector-manifest']);
const ALLOWED_EXACT_CATALOG_EXCEPTIONS = new Set(['@types/node']);

describe('TypeScript-only repository', () => {
  test('contains no Python files', () => {
    const pythonFiles = walkFiles().filter((path) => path.endsWith('.py'));
    expect(pythonFiles, 'Python files are not allowed in this repository').toEqual([]);
  });
});

describe('workspace dependency catalog', () => {
  test('every workspace package refers to dependencies via catalog: or workspace:*', () => {
    const violations: string[] = [];
    for (const file of workspacePackageJsonPaths()) {
      const manifest = JSON.parse(readText(file)) as PackageManifest;
      for (const field of ['dependencies', 'devDependencies'] as const) {
        for (const [dep, version] of Object.entries(manifest[field] ?? {})) {
          const ok = dep.startsWith('@embassys/')
            ? version === 'workspace:*' || version === 'catalog:'
            : version === 'catalog:';
          if (!ok) violations.push(`${file} (${field}): ${dep} = ${version}`);
        }
      }
    }
    expect(
      violations,
      'use catalog: in package.json and pin versions in pnpm-workspace.yaml',
    ).toEqual([]);
  });

  test('pnpm-workspace.yaml catalog pins exact versions', () => {
    const yaml = readText('pnpm-workspace.yaml');
    const afterCatalog = yaml.split(/^catalog:\n/m)[1] ?? '';
    const catalogBlock = afterCatalog.split(/^\S/m)[0] ?? '';
    const nonExact: string[] = [];
    for (const line of catalogBlock.split('\n')) {
      const match = /^\s+['"]?([^'":]+)['"]?:\s*(.+)$/.exec(line);
      if (!match) continue;
      const name = match[1]!.trim();
      const version = match[2]!.trim().replace(/^['"]|['"]$/g, '');
      if (ALLOWED_EXACT_CATALOG_EXCEPTIONS.has(name)) continue;
      if (version === 'workspace:*' || version.startsWith('npm:')) continue;
      if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
        nonExact.push(`${name}: ${version}`);
      }
    }
    expect(nonExact, 'catalog entries should pin exact versions').toEqual([]);
  });
});

describe('platform-neutral boundaries', () => {
  test('packages/* and apps/* runtime dependencies never include cloud provider SDKs', () => {
    const violations: string[] = [];
    for (const group of ['packages', 'apps']) {
      for (const name of list(group).sort()) {
        const file = `${group}/${name}/package.json`;
        if (!exists(file)) continue;
        const manifest = JSON.parse(readText(file)) as PackageManifest;
        for (const dep of Object.keys(manifest.dependencies ?? {})) {
          if (PROVIDER_SDK.test(dep)) violations.push(`${file}: ${dep}`);
        }
      }
    }
    expect(violations, 'provider SDKs belong in adapters/<provider>').toEqual([]);
  });
});

describe('connector isolation', () => {
  test('connector packages depend only on @embassys/connector-sdk within @embassys/*', () => {
    const violations: string[] = [];
    for (const name of list('packages').sort()) {
      if (!name.startsWith('connector-') || CONNECTOR_INFRA.has(name)) continue;
      const file = `packages/${name}/package.json`;
      if (!exists(file)) continue;
      const manifest = JSON.parse(readText(file)) as PackageManifest;
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        if (dep.startsWith('@embassys/') && dep !== '@embassys/connector-sdk') {
          violations.push(`${file}: ${dep}`);
        }
      }
    }
    expect(violations, 'connectors may depend only on @embassys/connector-sdk').toEqual([]);
  });

  test('specific connectors are imported only in their package, server registration, mocks, or apps/live', () => {
    const specificConnectors = list('packages')
      .filter((name) => name.startsWith('connector-') && !CONNECTOR_INFRA.has(name))
      .map((name) => `@embassys/${name}`);
    expect(specificConnectors.length).toBeGreaterThan(0);

    const importPattern = new RegExp(
      `['"](?:${specificConnectors.map((s) => s.replace('/', '\\/')).join('|')})(?:/[^'"]*)?['"]`,
    );
    const srcFiles = walkFiles().filter(
      (path) =>
        /^(packages|apps|adapters|examples)\/[^/]+\/src\/.+\.(ts|tsx|js|mjs)$/.test(path) &&
        !path.startsWith('apps/live/src/') &&
        !path.startsWith('packages/mock-') &&
        path !== 'apps/server/src/connectors.ts',
    );
    const violations: string[] = [];
    for (const file of srcFiles) {
      const ownPackage = /^packages\/(connector-[^/]+)\//.exec(file)?.[1];
      const lines = readText(file).split('\n');
      lines.forEach((line, index) => {
        const match = importPattern.exec(line);
        if (!match) return;
        if (ownPackage && match[0].includes(`@embassys/${ownPackage}`)) return;
        violations.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(
      violations,
      'specific connectors must only be referenced in their package, apps/server/src/connectors.ts, mocks, or apps/live',
    ).toEqual([]);
  });
});

describe('markdown documentation links', () => {
  test('all relative file links in active Markdown docs resolve', () => {
    const markdownFiles = walkFiles().filter(
      (path) => path.endsWith('.md') && !path.startsWith('docs/log/'),
    );
    expect(markdownFiles.length).toBeGreaterThan(10);

    const broken: string[] = [];
    for (const file of markdownFiles) {
      const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
      const lines = readText(file).split('\n');
      lines.forEach((line, index) => {
        for (const [, target] of line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)\)/g)) {
          const rawPath = target!.split('#')[0]!;
          if (!rawPath || /^[a-z]+:/i.test(rawPath) || rawPath.startsWith('/')) continue;
          const decoded = decodeURIComponent(rawPath);
          const resolved = normalizeRelative(dir, decoded);
          if (!resolved || !exists(resolved)) {
            broken.push(`${file}:${index + 1}: ${rawPath}`);
          }
        }
      });
    }
    expect(broken, 'broken relative Markdown file links').toEqual([]);
  });
});

function normalizeRelative(baseDir: string, relativePath: string): string | null {
  const parts = baseDir ? baseDir.split('/') : [];
  for (const segment of relativePath.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}
