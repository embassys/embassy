import { secret } from '@embassys/connector-sdk';
import * as z from 'zod';

/**
 * What the server's admin creates in Todoist's App Management Console and
 * pastes on the admin page, or a headless deployment sets as
 * `EMBASSY_TODOIST_*` (D109).
 */
export const todoistSettings = z.object({
  /** The app's Client ID. */
  clientId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,128}$/, "must be the app's Client ID"),
  /** The app's Client secret. */
  clientSecret: secret(z.string().trim().min(8)),
});
export type TodoistSettings = z.infer<typeof todoistSettings>;
