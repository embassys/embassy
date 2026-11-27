/** What the provider interfaces (`defineEmail`, `defineCalendar`, `defineDocs`) share. */
import { ConnectorError } from '../errors.ts';

/** At most this many provider requests at once, so one page cannot open dozens of sockets. */
export const PROVIDER_CONCURRENCY = 8;

/** Refuses a provider's next page token that names the page just read, which would page forever. */
export function repeated(next: string | null, cursor: string | undefined): void {
  if (next !== null && next === cursor)
    throw new ConnectorError('invalid_response', 'page token repeated');
}
