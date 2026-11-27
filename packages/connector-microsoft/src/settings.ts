import { secret } from '@embassys/connector-sdk';
import * as z from 'zod';

/** A directory (tenant) ID: a GUID. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What the tenant's admin creates in the Microsoft Entra admin center and
 * pastes on the admin page, or a headless deployment sets as
 * `EMBASSY_MICROSOFT_*` (D109).
 */
export const microsoftSettings = z.object({
  /** The app registration's Application (client) ID. */
  clientId: z.string().trim().regex(GUID, 'must be the Application (client) ID, a GUID'),
  /** The client secret's Value, not its Secret ID. */
  clientSecret: secret(z.string().min(1)),
  /** The day the client secret expires, as Entra shows it, for the admin page's warning (R18). */
  clientSecretExpires: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a day, written YYYY-MM-DD')
    .optional(),
  /**
   * Who may connect: `common` (work, school and personal accounts, the
   * default), `organizations`, `consumers`, or one organization's directory
   * ID or domain.
   */
  tenant: z
    .string()
    .trim()
    .regex(
      /^(common|organizations|consumers|[0-9a-f-]{36}|[a-z0-9-]+(\.[a-z0-9-]+)+)$/i,
      'must be common, organizations, consumers, a directory ID or a domain',
    )
    .optional(),
});
export type MicrosoftSettings = z.infer<typeof microsoftSettings>;
