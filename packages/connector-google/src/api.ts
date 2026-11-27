/**
 * What every Google API call shares: how Google's errors read. How many run
 * at once is the SDK's (`PROVIDER_CONCURRENCY`). The calls themselves go through `RunContext.http`, which keeps
 * the limits of one provider call (`@embassys/connector-sdk`).
 */
import { ConnectorError, retryAfter, type MapError } from '@embassys/connector-sdk';

function reasonsIn(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return (items as unknown[]).flatMap((item) =>
    typeof item === 'object' && item !== null && 'reason' in item && typeof item.reason === 'string'
      ? [item.reason]
      : [],
  );
}

/** Google's JSON error body: `{error: {code, message, errors: [{reason}], status}}`. */
function googleReasons(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('error' in body)) return [];
  const error = body.error;
  if (typeof error === 'string') return [error];
  if (typeof error !== 'object' || error === null) return [];
  const reasons: string[] = [];
  if ('status' in error && typeof error.status === 'string') reasons.push(error.status);
  if ('errors' in error) reasons.push(...reasonsIn(error.errors));
  if ('details' in error) reasons.push(...reasonsIn(error.details));
  return reasons;
}

/** The APIs a Google error names (`details[].metadata.service`), such as `docs.googleapis.com`. */
function googleServices(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('error' in body)) return [];
  const error = body.error;
  if (typeof error !== 'object' || error === null || !('details' in error)) return [];
  if (!Array.isArray(error.details)) return [];
  const services: string[] = [];
  for (const item of error.details as unknown[]) {
    if (typeof item !== 'object' || item === null || !('metadata' in item)) continue;
    const metadata = item.metadata;
    if (
      typeof metadata === 'object' &&
      metadata !== null &&
      'service' in metadata &&
      typeof metadata.service === 'string'
    ) {
      services.push(metadata.service);
    }
  }
  return services;
}

/** An API not turned on in the server's Google project: the admin's setup, not the owner's consent. */
const DISABLED_REASONS = new Set(['SERVICE_DISABLED', 'accessNotConfigured']);
const SCOPE_REASONS = new Set([
  'insufficientPermissions',
  'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
  'PERMISSION_DENIED',
]);
const RATE_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'RESOURCE_EXHAUSTED',
  'quotaExceeded',
]);

/** Turns a failed Google answer into a ConnectorError with a reason assistants can act on. */
export const googleError: MapError = (response, { text, json }) => {
  const reasons = googleReasons(json);
  const services = googleServices(json);
  const detail =
    `${response.status} ${reasons.join(',') || text.slice(0, 200)}` +
    (services.length ? ` ${services.join(',')}` : '');
  if (response.status === 401 || reasons.includes('invalid_grant')) {
    return new ConnectorError('reconnect_required', detail);
  }
  if (response.status === 429 || reasons.some((r) => RATE_REASONS.has(r))) {
    return new ConnectorError('rate_limited', detail, { retryAfter: retryAfter(response) });
  }
  if (response.status === 403 && reasons.some((r) => DISABLED_REASONS.has(r))) {
    return new ConnectorError('provider_configuration_error', detail);
  }
  if (response.status === 403 && reasons.some((r) => SCOPE_REASONS.has(r))) {
    return new ConnectorError('insufficient_scope', detail);
  }
  if (response.status >= 500) return new ConnectorError('temporarily_unavailable', detail);
  return new ConnectorError('upstream_error', detail);
};
