/**
 * The CASA AL1 claims that something is absent from the code (docs/casa.md):
 * no code made from strings, no processes started, no XML or template engine,
 * no TLS check turned off, no `Math.random` and SHA-1 only where it is no
 * security. Each scan reads the source only, never `node_modules`, a build or
 * a generated bundle, and names the file and line it found.
 */
import { describe, expect, test } from 'vite-plus/test';
import { exists, isFolder, list, readText } from './files.ts';

const CODE = /\.(ts|tsx|js|mjs|cjs)$/;
/** Builds and generated bundles: what they hold comes from the source scanned here. */
const SKIPPED = new Set([
  'node_modules',
  'dist',
  'build',
  '.output',
  'cdk.out',
  'apps/web/src/generated',
  // Built from packages/card/app, which is scanned.
  'packages/card/src/card.ts',
]);

/** The workspace folders `pattern` names, `*` standing for any one folder. */
function folders(pattern: string): string[] {
  const [head, ...rest] = pattern.split('/*/');
  if (!rest.length) return exists(head!) ? [head!] : [];
  return list(head!)
    .map((name) => `${head}/${name}/${rest.join('/*/')}`)
    .filter((path) => exists(path));
}

/** Every source file under the folders, as paths from the repository's root. */
function sourceFiles(...patterns: string[]): string[] {
  const found: string[] = [];
  const walk = (path: string) => {
    if (SKIPPED.has(path) || SKIPPED.has(path.split('/').at(-1)!)) return;
    if (isFolder(path)) for (const name of list(path)) walk(`${path}/${name}`);
    else if (CODE.test(path)) found.push(path);
  };
  for (const pattern of patterns) for (const folder of folders(pattern)) walk(folder);
  return found.sort();
}

/** Each line of `files` that matches, as `file:line: text`. */
function hits(files: string[], pattern: RegExp): string[] {
  return files.flatMap((file) =>
    readText(file)
      .split('\n')
      .flatMap((line, at) => (pattern.test(line) ? [`${file}:${at + 1}: ${line.trim()}`] : [])),
  );
}

/** The server, the packages, the adapters and the web app: what runs for people. */
const PRODUCT = sourceFiles(
  'apps/server/src',
  'apps/web/app',
  'apps/web/src',
  'apps/web/start',
  'packages/*/src',
  'packages/*/app',
  'adapters/*/src',
);
/** The server's side only: the server, the packages it is made of and the adapters. */
const SERVER = sourceFiles('apps/server/src', 'packages/*/src', 'adapters/*/src');
/** Everything a deployment runs, its infrastructure code and the examples included. */
const DEPLOYED = [
  ...PRODUCT,
  ...sourceFiles('deploy/aws-ecs/src', 'deploy/aws-ecs/bin', 'examples/*/src'),
];

/** Every package.json of the repository, with the dependencies it names. */
function packageDependencies(): { file: string; names: string[] }[] {
  const files = [
    'package.json',
    ...folders('apps/*/package.json'),
    ...folders('packages/*/package.json'),
    ...folders('adapters/*/package.json'),
    ...folders('examples/*/package.json'),
    ...folders('deploy/aws-ecs/package.json'),
  ];
  return files.map((file) => {
    const manifest = JSON.parse(readText(file)) as Record<
      string,
      Record<string, string> | undefined
    >;
    const names = [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ].flatMap((field) => Object.keys(manifest[field] ?? {}));
    return { file, names };
  });
}

/** The names in the workspace's catalog, which the package.json files refer to. */
function catalogNames(): string[] {
  return [...readText('pnpm-workspace.yaml').matchAll(/^ {2,4}'?([@\w./-]+)'?:/gm)].map(
    (match) => match[1]!,
  );
}

const XML = /xml|xpath|(^|[/-])sax($|[-.])/i;
const TEMPLATE_ENGINES =
  /^(handlebars|mustache|ejs|pug|jade|nunjucks|liquidjs|liquid|eta|dot|twig|hogan\.js|marko|squirrelly|swig|art-template|dustjs-linkedin|lodash\.template|velocityjs|jsrender|haml|vash|eco|blade)$/i;

describe('CASA 1.3.3 verifiers come from a secure random source', () => {
  test('no Math.random in the server, the packages, the adapters or the web app', () => {
    expect(PRODUCT.length, 'CASA 1.3.3: the scan found no source').toBeGreaterThan(100);
    expect(hits(PRODUCT, /\bMath\.random\b/), 'CASA 1.3.3: Math.random in product source').toEqual(
      [],
    );
  });
});

describe('CASA 4.1.2 TLS certificates are always checked', () => {
  test('no rejectUnauthorized: false and no NODE_TLS_REJECT_UNAUTHORIZED', () => {
    expect(
      hits(
        DEPLOYED,
        /rejectUnauthorized\s*:\s*(false|0)|NODE_TLS_REJECT_UNAUTHORIZED|checkServerIdentity\s*:/,
      ),
      'CASA 4.1.2: TLS verification turned off',
    ).toEqual([]);
  });
});

describe('CASA 4.1.3 no weak cryptography', () => {
  /** Name-based UUIDs (as Python's uuid5) and the five-character prefix Have I Been Pwned is sent. */
  const ALLOWED = [
    'apps/server/src/catalog.ts',
    'apps/server/src/mcp-events.ts',
    'packages/auth/src/email-sign-in.ts',
  ];

  test('SHA-1 only for UUIDv5 names and the breached-password range prefix', () => {
    const found = hits(PRODUCT, /['"`](SHA-?1|sha-?1)['"`]/);
    expect(
      found.filter((hit) => !ALLOWED.includes(hit.split(':')[0]!)),
      'CASA 4.1.3: SHA-1 outside its two allowed uses',
    ).toEqual([]);
  });

  test('no MD5, DES, RC4 or a cipher mode without authentication', () => {
    expect(
      hits(
        PRODUCT,
        /['"`](md5|MD5|des|DES|3des|rc4|RC4|AES-CBC|aes-\d+-cbc|AES-CTR|aes-\d+-ecb)['"`]|createCipher\(/,
      ),
      'CASA 4.1.3: weak or unauthenticated cryptography',
    ).toEqual([]);
  });
});

describe('CASA 5.1.3 no code made from strings', () => {
  test('no eval, new Function or vm in the server, the packages or the web app', () => {
    expect(
      hits(
        PRODUCT,
        /(^|[^\w.$])eval\s*\(|\bnew\s+Function\s*\(|(^|[^\w.$])Function\s*\(\s*['"`]|['"](node:)?vm['"]|\bset(Timeout|Interval)\s*\(\s*['"`]/,
      ),
      'CASA 5.1.3: dynamic code execution',
    ).toEqual([]);
  });
});

describe('CASA 5.1.4 no server-side template engine', () => {
  test('no template engine in any package.json or the catalog', () => {
    const found = packageDependencies().flatMap(({ file, names }) =>
      names.filter((name) => TEMPLATE_ENGINES.test(name)).map((name) => `${file}: ${name}`),
    );
    found.push(
      ...catalogNames()
        .filter((name) => TEMPLATE_ENGINES.test(name))
        .map((name) => `pnpm-workspace.yaml: ${name}`),
    );
    expect(found, 'CASA 5.1.4: a template engine is a dependency').toEqual([]);
  });
});

describe('CASA 5.1.6 no XML or XPath', () => {
  test('no XML or XPath library in any package.json or the catalog', () => {
    const found = packageDependencies().flatMap(({ file, names }) =>
      names.filter((name) => XML.test(name)).map((name) => `${file}: ${name}`),
    );
    found.push(
      ...catalogNames()
        .filter((name) => XML.test(name))
        .map((name) => `pnpm-workspace.yaml: ${name}`),
    );
    expect(found, 'CASA 5.1.6: an XML or XPath library is a dependency').toEqual([]);
  });

  test('the server side parses no XML', () => {
    expect(
      hits(
        SERVER,
        /\bDOMParser\b|\bXMLParser\b|parseFromString|\bxpath\b|XPathEvaluator|evaluate\(\s*['"`]\//i,
      ),
      'CASA 5.1.6: XML parsed on the server',
    ).toEqual([]);
  });
});

describe('CASA 5.1.7 no markup from data in the web app', () => {
  /** Fixed SVG icons compiled into the app: the brand icons and the assistants' marks. */
  const ICONS = ['apps/web/app/ui/icons.tsx', 'apps/web/app/ui/agentMark.tsx'];

  test('dangerouslySetInnerHTML only in the allowed icon files', () => {
    const web = PRODUCT.filter((file) => !file.startsWith('packages/card/'));
    const found = hits(
      web,
      /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write\(/,
    );
    expect(
      found.filter((hit) => !ICONS.includes(hit.split(':')[0]!)),
      'CASA 5.1.7: markup inserted outside the icon files',
    ).toEqual([]);
  });

  test('the icon files insert only their own constants', () => {
    expect(
      hits(ICONS, /dangerouslySetInnerHTML/).map((hit) => hit.replace(/^[^:]+:\d+: /, '')),
      'CASA 5.1.7: an icon file inserts something other than a built-in constant',
    ).toEqual([
      '<g dangerouslySetInnerHTML={{ __html: BRAND_ICONS[name] }} />',
      '<svg viewBox={mark.viewBox} focusable="false" dangerouslySetInnerHTML={{ __html: mark.body }} />',
    ]);
  });

  // Envoy's MCP App card, which the assistant shows in its own sandboxed
  // frame, is not the web app: it shows an email's HTML once DOMPurify has
  // cleaned it (packages/card/app/email-html.ts), and nowhere else.
  test('the MCP App card inserts markup only in the email body, through DOMPurify', () => {
    const card = PRODUCT.filter((file) => file.startsWith('packages/card/'));
    expect(
      hits(
        card,
        /dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|document\.write\(/,
      ).map((hit) => hit.split(':')[0]),
      'CASA 5.1.7: the card inserts markup somewhere new',
    ).toEqual(['packages/card/app/views/EmailBody.tsx']);
    expect(
      readText('packages/card/app/views/EmailBody.tsx'),
      'CASA 5.1.7: the card’s email body is no longer cleaned first',
    ).toMatch(/const clean = useMemo\(\(\) => emailHtml\(html\)/);
    expect(readText('packages/card/app/email-html.ts')).toMatch(
      /import DOMPurify from 'dompurify'/,
    );
  });
});

describe('CASA 5.1.9 the server starts no processes', () => {
  test('no child_process, exec or spawn in the server, the packages or the adapters', () => {
    expect(
      hits(
        SERVER,
        /['"](node:)?child_process['"]|(^|[^\w.$])(exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(|\b(Bun\.spawn|Deno\.run|Deno\.Command)\b/,
      ),
      'CASA 5.1.9: a process is started',
    ).toEqual([]);
  });
});
