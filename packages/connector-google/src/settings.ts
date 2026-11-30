import { secret } from '@embassys/connector-sdk';
import * as z from 'zod';

/**
 * What the tenant's admin creates in Google Cloud Console and pastes on the
 * admin page, or a headless deployment sets as `EMBASSY_GOOGLE_*` (D109).
 */
export const googleSettings = z.object({
  clientId: z
    .string()
    .trim()
    .regex(/\.apps\.googleusercontent\.com$/, 'must end in .apps.googleusercontent.com'),
  clientSecret: secret(z.string().min(1)),
  /**
   * Where the browser goes to consent, when the deployment puts another page
   * in front of Google's; Google's own by default.
   */
  authorizeUrl: z.url({ protocol: /^https$/, error: 'must be an https address' }).optional(),
  /**
   * Whether Gmail serves `update_email` (D261): connecting Gmail then also
   * asks for `gmail.modify`, a restricted scope Google verifies on its own,
   * so it is off unless the deployment turns it on
   * (`EMBASSY_GOOGLE_GMAIL_CHANGES`). A variable's `true` or `false`, or a
   * boolean in code.
   */
  gmailChanges: z.union([z.boolean(), z.stringbool()]).optional(),
});
export type GoogleSettings = z.infer<typeof googleSettings>;
