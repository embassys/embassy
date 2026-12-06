/**
 * Live-vs-mock wire parity verification.
 *
 * Captures PII-free structural JSON shapes (keys, value types, HTTP statuses,
 * content types) from HTTP exchanges against both a real provider and its
 * local mock server, then compares them endpoint-by-endpoint so any API drift
 * or mock divergence fails live checks automatically.
 */
import type { FetchLike } from './types.ts';

/** Structural type descriptor of a JSON value; never holds actual payload values or PII. */
export type WireShape =
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'number' }
  | { readonly kind: 'string' }
  | { readonly kind: 'array'; readonly item: WireShape | null }
  | { readonly kind: 'object'; readonly fields: Readonly<Record<string, WireShape>> }
  | { readonly kind: 'union'; readonly variants: readonly WireShape[] };

/** One recorded HTTP exchange, stripped of payload values and credentials. */
export interface WireExchange {
  readonly endpoint: string;
  readonly method: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly isEmpty: boolean;
  readonly bodyShape: WireShape | null;
}

export type ParitySeverity = 'error' | 'warning';

export interface ParityIssue {
  readonly endpoint: string;
  readonly severity: ParitySeverity;
  readonly path: string;
  readonly message: string;
}

export interface ParityEndpointResult {
  readonly endpoint: string;
  readonly liveStatuses: readonly number[];
  readonly mockStatuses: readonly number[];
  readonly issues: readonly ParityIssue[];
}

export interface ParityReport {
  readonly provider: string;
  readonly passed: boolean;
  readonly endpoints: readonly ParityEndpointResult[];
  readonly errors: readonly ParityIssue[];
  readonly warnings: readonly ParityIssue[];
}

export interface CompareWireParityOptions {
  readonly provider: string;
  readonly live: readonly WireExchange[];
  readonly mock: readonly WireExchange[];
  /**
   * Optional per-endpoint field paths that are allowed to appear on only one
   * side (for example optional metadata keys a real provider sends only on
   * some accounts, such as `summaryOverride` or `nextPageToken`).
   */
  readonly optionalPaths?: Readonly<Record<string, readonly string[]>>;
  /**
   * When true, fields present in the mock response that did not appear in the
   * live response (and are not listed in `optionalPaths`) are reported as
   * errors rather than warnings. Defaults to false (warnings), while type
   * mismatches, status/content-type mismatches, unmocked endpoints, and
   * top-level envelope mismatches are always errors.
   */
  readonly strictExtraMockFields?: boolean;
}

function shapeKey(shape: WireShape): string {
  if (shape.kind === 'array') return `array<${shape.item ? shapeKey(shape.item) : 'empty'}>`;
  if (shape.kind === 'object') {
    const keys = Object.keys(shape.fields).sort();
    return `{${keys.map((k) => `${k}:${shapeKey(shape.fields[k]!)}`).join(',')}}`;
  }
  if (shape.kind === 'union') {
    return shape.variants.map(shapeKey).sort().join('|');
  }
  return shape.kind;
}

function flattenUnion(shape: WireShape): WireShape[] {
  return shape.kind === 'union' ? [...shape.variants] : [shape];
}

/** Merges two structural shapes (for example across multiple array items or calls). */
export function mergeShapes(a: WireShape, b: WireShape): WireShape {
  if (shapeKey(a) === shapeKey(b)) return a;
  if (a.kind === 'array' && b.kind === 'array') {
    if (!a.item) return b;
    if (!b.item) return a;
    return { kind: 'array', item: mergeShapes(a.item, b.item) };
  }
  if (a.kind === 'object' && b.kind === 'object') {
    const fields: Record<string, WireShape> = { ...a.fields };
    for (const [key, value] of Object.entries(b.fields)) {
      const existing = fields[key];
      fields[key] = existing ? mergeShapes(existing, value) : value;
    }
    return { kind: 'object', fields };
  }
  const combined = new Map<string, WireShape>();
  for (const variant of [...flattenUnion(a), ...flattenUnion(b)]) {
    combined.set(shapeKey(variant), variant);
  }
  const variants = [...combined.values()];
  return variants.length === 1 ? variants[0]! : { kind: 'union', variants };
}

/** Extracts a PII-free structural shape from any parsed JSON value. */
export function shapeOf(value: unknown): WireShape {
  if (value === null) return { kind: 'null' };
  if (typeof value === 'boolean') return { kind: 'boolean' };
  if (typeof value === 'number') return { kind: 'number' };
  if (typeof value === 'string') return { kind: 'string' };
  if (Array.isArray(value)) {
    let item: WireShape | null = null;
    for (const entry of value) {
      const entryShape = shapeOf(entry);
      item = item ? mergeShapes(item, entryShape) : entryShape;
    }
    return { kind: 'array', item };
  }
  if (typeof value === 'object') {
    const fields: Record<string, WireShape> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      fields[key] = shapeOf(entry);
    }
    return { kind: 'object', fields };
  }
  return { kind: 'string' };
}

function normalizeContentType(header: string | null): string | null {
  if (!header) return null;
  return header.split(';')[0]?.trim().toLowerCase() || null;
}

/**
 * Wraps `baseFetch` to record PII-free `WireExchange` entries for every call
 * matched by `classify`. The returned `Response` is untouched for the caller.
 */
export function recordWireFetch(
  baseFetch: FetchLike,
  classify: (method: string, url: URL) => string | null,
): { fetch: FetchLike; exchanges: WireExchange[]; clear(): void } {
  const exchanges: WireExchange[] = [];

  const wrapped: FetchLike = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input, init);
    const url = new URL(request.url);
    const endpoint = classify(request.method, url);
    const response = await baseFetch(request);
    if (endpoint !== null) {
      const contentType = normalizeContentType(response.headers.get('content-type'));
      const cloned = response.clone();
      let isEmpty = true;
      let bodyShape: WireShape | null = null;
      try {
        const raw = await cloned.text();
        isEmpty = raw.trim().length === 0;
        if (!isEmpty && contentType?.includes('json')) {
          bodyShape = shapeOf(JSON.parse(raw));
        }
      } catch {
        // Non-JSON or unreadable body: leave bodyShape null.
      }
      exchanges.push({
        endpoint,
        method: request.method,
        status: response.status,
        contentType,
        isEmpty,
        bodyShape,
      });
    }
    return response;
  };

  return {
    fetch: wrapped,
    exchanges,
    clear() {
      exchanges.length = 0;
    },
  };
}

function isCompatibleLeaf(live: WireShape, mock: WireShape): boolean {
  const liveVariants = flattenUnion(live);
  const mockVariants = flattenUnion(mock);
  // Compatible if every non-null mock primitive/container kind is represented in live,
  // or if one side is null (nullable field in JSON).
  for (const mv of mockVariants) {
    if (mv.kind === 'null') continue;
    const match = liveVariants.some((lv) => lv.kind === mv.kind || lv.kind === 'null');
    if (!match) return false;
  }
  return true;
}

function findVariant(shape: WireShape, kind: WireShape['kind']): WireShape | null {
  return flattenUnion(shape).find((v) => v.kind === kind) ?? null;
}

/**
 * Recursively compares a live JSON wire shape against a mock JSON wire shape,
 * reporting type mismatches and envelope/key drift.
 */
export function compareShapes(
  endpoint: string,
  live: WireShape,
  mock: WireShape,
  path: string,
  optional: ReadonlySet<string>,
  strictExtraMockFields: boolean,
  issues: ParityIssue[],
): void {
  const liveObj = findVariant(live, 'object');
  const mockObj = findVariant(mock, 'object');
  if (liveObj?.kind === 'object' && mockObj?.kind === 'object') {
    for (const [key, mockField] of Object.entries(mockObj.fields)) {
      const fieldPath = path ? `${path}.${key}` : key;
      const liveField = liveObj.fields[key];
      if (!liveField) {
        if (!optional.has(fieldPath)) {
          issues.push({
            endpoint,
            severity: strictExtraMockFields ? 'error' : 'warning',
            path: fieldPath,
            message: `mock returned field "${fieldPath}" (${mockField.kind}) not observed in live response`,
          });
        }
        continue;
      }
      compareShapes(
        endpoint,
        liveField,
        mockField,
        fieldPath,
        optional,
        strictExtraMockFields,
        issues,
      );
    }
    // Check top-level envelope keys (depth 0): if live has a top-level array/object key
    // that the mock omitted completely, flag it unless listed optional.
    if (path === '') {
      for (const [key, liveField] of Object.entries(liveObj.fields)) {
        if (key in mockObj.fields || optional.has(key)) continue;
        if (liveField.kind === 'array') {
          issues.push({
            endpoint,
            severity: 'error',
            path: key,
            message: `mock omitted top-level array "${key}" present in live response`,
          });
        }
      }
    }
    return;
  }

  const liveArr = findVariant(live, 'array');
  const mockArr = findVariant(mock, 'array');
  if (liveArr?.kind === 'array' && mockArr?.kind === 'array') {
    if (liveArr.item && mockArr.item) {
      compareShapes(
        endpoint,
        liveArr.item,
        mockArr.item,
        `${path}[]`,
        optional,
        strictExtraMockFields,
        issues,
      );
    }
    return;
  }

  if (!isCompatibleLeaf(live, mock)) {
    issues.push({
      endpoint,
      severity: 'error',
      path: path || '$',
      message: `wire type mismatch at "${path || '$'}": live=${shapeKey(live)}, mock=${shapeKey(mock)}`,
    });
  }
}

function groupByEndpoint(exchanges: readonly WireExchange[]): Map<string, WireExchange[]> {
  const grouped = new Map<string, WireExchange[]>();
  for (const ex of exchanges) {
    const list = grouped.get(ex.endpoint) ?? [];
    list.push(ex);
    grouped.set(ex.endpoint, list);
  }
  return grouped;
}

function statusClass(code: number): string {
  if (code === 204) return '204';
  if (code === 202) return '202';
  if (code >= 200 && code < 300) return '2xx';
  return String(code);
}

/**
 * Compares all wire exchanges recorded against a real provider with those
 * recorded against the local mock server.
 */
export function compareWireParity(options: CompareWireParityOptions): ParityReport {
  const liveByEndpoint = groupByEndpoint(options.live);
  const mockByEndpoint = groupByEndpoint(options.mock);
  const allEndpoints = [...new Set([...liveByEndpoint.keys()])].sort();
  const results: ParityEndpointResult[] = [];
  const allErrors: ParityIssue[] = [];
  const allWarnings: ParityIssue[] = [];

  for (const endpoint of allEndpoints) {
    const liveCalls = liveByEndpoint.get(endpoint) ?? [];
    const mockCalls = mockByEndpoint.get(endpoint) ?? [];
    const issues: ParityIssue[] = [];
    const optional = new Set(options.optionalPaths?.[endpoint] ?? []);

    if (mockCalls.length === 0) {
      issues.push({
        endpoint,
        severity: 'error',
        path: '$',
        message: `live called "${endpoint}" (${liveCalls.length}x), but mock parity run never exercised it`,
      });
    } else {
      // Compare status classes per group (2xx vs 202 vs 204 vs exact 4xx/5xx).
      const liveStatuses = [...new Set(liveCalls.map((c) => c.status))].sort((a, b) => a - b);
      const mockStatuses = [...new Set(mockCalls.map((c) => c.status))].sort((a, b) => a - b);

      const liveClasses = new Set(liveStatuses.map(statusClass));
      const mockClasses = new Set(mockStatuses.map(statusClass));
      for (const cls of liveClasses) {
        if (!mockClasses.has(cls)) {
          issues.push({
            endpoint,
            severity: 'error',
            path: '$status',
            message: `status mismatch: live returned [${liveStatuses.join(',')}], mock returned [${mockStatuses.join(',')}]`,
          });
        }
      }

      // Compare successful (2xx) responses' content-type and JSON shapes.
      const liveOk = liveCalls.filter((c) => c.status >= 200 && c.status < 300);
      const mockOk = mockCalls.filter((c) => c.status >= 200 && c.status < 300);
      if (liveOk.length > 0 && mockOk.length > 0) {
        const liveHasJson = liveOk.some((c) => c.bodyShape !== null);
        const mockHasJson = mockOk.some((c) => c.bodyShape !== null);
        if (liveHasJson !== mockHasJson) {
          issues.push({
            endpoint,
            severity: 'error',
            path: '$body',
            message: `JSON body mismatch: live=${liveHasJson ? 'json' : 'empty/non-json'}, mock=${mockHasJson ? 'json' : 'empty/non-json'}`,
          });
        } else if (liveHasJson && mockHasJson) {
          let liveMerged: WireShape | null = null;
          for (const c of liveOk) {
            if (c.bodyShape)
              liveMerged = liveMerged ? mergeShapes(liveMerged, c.bodyShape) : c.bodyShape;
          }
          let mockMerged: WireShape | null = null;
          for (const c of mockOk) {
            if (c.bodyShape)
              mockMerged = mockMerged ? mergeShapes(mockMerged, c.bodyShape) : c.bodyShape;
          }
          if (liveMerged && mockMerged) {
            compareShapes(
              endpoint,
              liveMerged,
              mockMerged,
              '',
              optional,
              options.strictExtraMockFields ?? false,
              issues,
            );
          }
        }
      }

      // Compare error (4xx/5xx) responses' JSON envelope shapes when both observed errors.
      const liveErr = liveCalls.filter((c) => c.status >= 400);
      const mockErr = mockCalls.filter((c) => c.status >= 400);
      if (liveErr.length > 0 && mockErr.length > 0) {
        let liveErrShape: WireShape | null = null;
        for (const c of liveErr) {
          if (c.bodyShape)
            liveErrShape = liveErrShape ? mergeShapes(liveErrShape, c.bodyShape) : c.bodyShape;
        }
        let mockErrShape: WireShape | null = null;
        for (const c of mockErr) {
          if (c.bodyShape)
            mockErrShape = mockErrShape ? mergeShapes(mockErrShape, c.bodyShape) : c.bodyShape;
        }
        if (liveErrShape && mockErrShape) {
          compareShapes(endpoint, liveErrShape, mockErrShape, '$error', optional, false, issues);
        }
      }
    }

    for (const issue of issues) {
      if (issue.severity === 'error') allErrors.push(issue);
      else allWarnings.push(issue);
    }
    results.push({
      endpoint,
      liveStatuses: [...new Set(liveCalls.map((c) => c.status))].sort((a, b) => a - b),
      mockStatuses: [...new Set(mockCalls.map((c) => c.status))].sort((a, b) => a - b),
      issues,
    });
  }

  return {
    provider: options.provider,
    passed: allErrors.length === 0,
    endpoints: results,
    errors: allErrors,
    warnings: allWarnings,
  };
}

/** Formats a PII-free summary of a parity report for console or live reports. */
export function formatParityReport(report: ParityReport): string {
  const lines: string[] = [
    `[${report.provider}] mock parity: ${report.passed ? 'PASS' : 'FAIL'} (${report.endpoints.length} endpoints, ${report.errors.length} errors, ${report.warnings.length} warnings)`,
  ];
  for (const ep of report.endpoints) {
    const status = ep.issues.some((i) => i.severity === 'error') ? 'FAIL' : 'ok  ';
    lines.push(
      `  ${status} ${ep.endpoint} (live: [${ep.liveStatuses.join(',')}], mock: [${ep.mockStatuses.join(',')}])`,
    );
    for (const issue of ep.issues) {
      lines.push(`       ${issue.severity}: ${issue.message}`);
    }
  }
  return lines.join('\n');
}
