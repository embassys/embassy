/**
 * The client API's access list (`GET /v1/access`): the grants one person holds, or
 * gave, with what the pages show beside each, and the share links they
 * saved. The same list answers the MCP tool `list_grants`
 * (`../access-listing.ts`).
 */
import { apiError, pageLimit } from '../api.ts';
import { accessListing } from '../access-listing.ts';
import { refusals, type Refusals } from '../errors.ts';
import { userOf } from '../principal.ts';
import type { RouteModule } from '../services.ts';

const STATUSES = ['active', 'suspended', 'revoked', 'expired'];

/** A target the list cannot find or tell apart, as the client API answers it; anything else is unexpected. */
const ACCESS_REFUSALS: Refusals = ({ reason }) => {
  if (reason === 'target_not_found') return { status: 404, message: 'target_not_found' };
  if (reason === 'share_link_not_found') return { status: 404 };
  if (reason === 'share_link_invalid') return { status: 422 };
  if (reason === 'target_ambiguous') return { status: 409 };
  if (reason === 'cursor_invalid') return { status: 400 };
  return null;
};

export const accessRoutes: RouteModule = (app, s) => {
  app.get('/v1/access', refusals(ACCESS_REFUSALS), async (c) => {
    const userId = userOf(c).userId;
    const role = c.req.query('role') ?? 'requester';
    const status = c.req.query('status') || null;
    // `include_own=false` leaves out the person's own permissions (owner and
    // holder the same), which a list of the people they share with never shows.
    const own = c.req.query('include_own') ?? 'true';
    if (
      (role !== 'owner' && role !== 'requester') ||
      (status !== null && !STATUSES.includes(status)) ||
      (own !== 'true' && own !== 'false')
    )
      return apiError(c, 422, 'filter_invalid');
    return c.json(
      await accessListing(s, userId, null, {
        role,
        status,
        target: c.req.query('target') || null,
        template: c.req.query('template') || null,
        limit: pageLimit(c.req.query('limit'), 25, 100),
        cursor: c.req.query('cursor') || null,
        includeOwn: own === 'true',
      }),
    );
  });
};
