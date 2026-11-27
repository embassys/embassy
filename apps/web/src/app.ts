/**
 * What a deployment's own pages build on (D69, D89), as `@embassys/web/app`:
 * the session, the app's HTTP client and data layer, its router helpers, the
 * brand and the parts its pages are drawn with. A deployment's routes import
 * from here, never from the app's own files, so the app can change inside
 * without breaking them.
 */

// Who is signed in and the app's configuration.
export { useGuest, useReady, useSession, type State } from '../app/session';
export type { Me, Setup } from '../app/types';

// The one HTTP client: same-origin JSON with the session's CSRF token, error
// reports and the plain-language messages for failures.
export {
  allPages,
  api,
  APIError,
  apiPage,
  query,
  withCursor,
  type Method,
  type Options,
  type Page,
} from '../app/api';

// Reads and saves on the app's query cache.
export { useAction, useLoad, useQueryLoad, type Action, type Load, type Loaded } from '../app/data';
export { prefetch } from '../start/queries';
export { sessionQuery } from '../start/session';

// Addresses and moving between pages, under `/app`.
export { Link, navigate, paths, useLocation, useSearchParam } from '../app/router';

// The brand and what a build adds (`createAppRouter(routes, { brand, nav, head })`).
export { brand, DEFAULT_BRAND, titled, useBrand, type Brand } from '../app/brand';
export type { AppOptions, HeadOptions, NavPlace } from '../app/deployment';

// The parts the app's pages are drawn with, in the app's stylesheet.
export {
  Avatar,
  Badge,
  copyText,
  Dialog,
  Empty,
  FormError,
  Loading,
  Notice,
  useToast,
} from '../app/ui/bits';
export { Icon, type IconName } from '../app/ui/icons';
export { SeaPage } from '../app/ui/SeaPage';
export { PageTitle } from '../app/ui/title';
export { Mark, Wordmark } from '../app/ui/Wordmark';
