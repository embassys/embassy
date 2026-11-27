/**
 * Where the server writes what went wrong (D97): `platform.log` in `createEmbassy`, the
 * console by default. Each line is an event name, dotted and fixed (such as
 * `mail.not_set_up`), and a few fields; a field never holds a token, a
 * password, a key or a body. What tells whether a server is healthy goes to
 * `observe` too; this is the operator's log.
 */

export type LogFields = Record<string, unknown>;

export interface Log {
  error: (event: string, fields?: LogFields) => void;
  warn: (event: string, fields?: LogFields) => void;
}

/** The console, as the server logged before it had a port for it. */
export const consoleLog: Log = {
  error: (event, fields) => (fields ? console.error(event, fields) : console.error(event)),
  warn: (event, fields) => (fields ? console.warn(event, fields) : console.warn(event)),
};

/** A log that never throws: a broken one must not break what it reports on. */
export function safeLog(log: Log | undefined): Log {
  if (!log) return consoleLog;
  const guard =
    (write: (event: string, fields?: LogFields) => void) => (event: string, fields?: LogFields) => {
      try {
        write.call(log, event, fields);
      } catch {
        // Nowhere left to report it.
      }
    };
  return { error: guard(log.error), warn: guard(log.warn) };
}

/** What an error says, without its stack or anything it carries: for a field. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
