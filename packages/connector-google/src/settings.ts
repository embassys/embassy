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
});
export type GoogleSettings = z.infer<typeof googleSettings>;
