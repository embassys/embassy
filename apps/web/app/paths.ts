// Pure route parsing, canonical paths, and legacy redirects (shared by the
// browser router and the server HTML shell with zero React dependency).

export type Route =
  | { page: 'home' }
  /** Everyone you share with, either way (D184). */
  | { page: 'people' }
  /** The old lists, You share and Shared with you, which open People. */
  | { page: 'list'; dir: 'out' | 'in' }
  | { page: 'person'; dir: 'out' | 'in'; id: string }
  | { page: 'template'; dir: 'out' | 'in'; id: string }
  | { page: 'permission'; dir: 'out' | 'in'; id: string }
  /** A request your assistant sent that the other person has not answered, under You use. */
  | { page: 'sent'; dir: 'in'; id: string }
  | { page: 'request'; id: string }
  | { page: 'review'; id: string }
  /** A question for your agents (D259), which you approve before any of them sees it. */
  | { page: 'question'; id: string }
  | { page: 'links'; dir: 'out' | 'in' }
  | { page: 'connections' }
  | { page: 'connection'; id: string }
  /** Your agents, a page of their own beside Connectors (D171). */
  | { page: 'agents' }
  | { page: 'assistant'; id: string }
  | { page: 'allow'; id: string }
  | { page: 'activity' }
  | { page: 'entry'; id: string }
  | { page: 'account' }
  | { page: 'share' }
  /** The server's privacy policy or terms, which anyone may read, signed in or not. */
  | { page: 'legal'; doc: 'privacy' | 'terms' }
  /** Embassy's addition (D40): the server's admin pages, for admins only. */
  | { page: 'admin' }
  /** Embassy's addition (D212): the developer portal, while custom connectors are on. */
  | { page: 'developers' };

/** Where a person and a permission live, by direction; their list is People (D184). */
const listPath = { out: '/app/you-share', in: '/app/shared' } as const;
const PEOPLE = '/app/people';
const HOME = '/app/home';

// Old addresses keep working, including bookmarks and sign-in return paths.
const legacy: Record<string, string> = {
  '/app': HOME,
  '/app/requests': HOME,
  '/app/review': HOME,
  '/app/grants': PEOPLE,
  '/app/share-links': listPath.out + '/links',
};

export function parse(path: string): Route {
  const parts = path.replace(/\/+$/, '').split('/').slice(2);
  const [section, kind, id] = parts;
  if (section === 'home') return { page: 'home' };
  if (section === 'people') return { page: 'people' };
  if (section === 'requests' && kind) return { page: 'request', id: decodeURIComponent(kind) };
  if (section === 'reviews' && kind) return { page: 'review', id: decodeURIComponent(kind) };
  if (section === 'questions' && kind) return { page: 'question', id: decodeURIComponent(kind) };
  if (section === 'you-share' || section === 'shared') {
    const dir = section === 'you-share' ? 'out' : 'in';
    if (kind === 'people' && id) return { page: 'person', dir, id: decodeURIComponent(id) };
    if (kind === 'templates' && id) return { page: 'template', dir, id: decodeURIComponent(id) };
    if (kind === 'permissions' && id)
      return { page: 'permission', dir, id: decodeURIComponent(id) };
    if (kind === 'requests' && id && dir === 'in')
      return { page: 'sent', dir, id: decodeURIComponent(id) };
    if (kind === 'links') return { page: 'links', dir };
    return { page: 'list', dir };
  }
  if (section === 'connections') {
    if (kind === 'assistants' && id && parts[3] === 'allow')
      return { page: 'allow', id: decodeURIComponent(id) };
    if (kind === 'accounts' && id) return { page: 'connection', id: decodeURIComponent(id) };
    return kind === 'assistants' && id
      ? { page: 'assistant', id: decodeURIComponent(id) }
      : { page: 'connections' };
  }
  if (section === 'agents') return { page: 'agents' };
  if (section === 'activity')
    return kind ? { page: 'entry', id: decodeURIComponent(kind) } : { page: 'activity' };
  if (section === 'account') return { page: 'account' };
  if (section === 'share') return { page: 'share' };
  if (section === 'privacy' || section === 'terms') return { page: 'legal', doc: section };
  if (section === 'admin') return { page: 'admin' };
  if (section === 'developers') return { page: 'developers' };
  return { page: 'home' };
}

export const paths = {
  home: () => HOME,
  people: (side?: 'yours' | 'theirs') => PEOPLE + (side ? '?side=' + side : ''),
  list: (_dir?: 'out' | 'in') => PEOPLE,
  person: (dir: 'out' | 'in', id: string) => `${listPath[dir]}/people/${encodeURIComponent(id)}`,
  links: (dir: 'out' | 'in') => `${listPath[dir]}/links`,
  permission: (dir: 'out' | 'in', id: string) =>
    `${listPath[dir]}/permissions/${encodeURIComponent(id)}`,
  request: (id: string) => `/app/requests/${encodeURIComponent(id)}`,
  sent: (id: string) => `${listPath.in}/requests/${encodeURIComponent(id)}`,
  review: (id: string) => `/app/reviews/${encodeURIComponent(id)}`,
  question: (id: string) => `/app/questions/${encodeURIComponent(id)}`,
  entry: (role: 'owner' | 'requester', e: { trace_id: string; grant_id: string; occurred_at: string }) =>
    `/app/activity/${encodeURIComponent(e.trace_id)}?` +
    new URLSearchParams({ role, grant: e.grant_id, at: e.occurred_at }).toString(),
  connections: () => '/app/connections',
  agents: () => '/app/agents',
  connection: (id: string) => `/app/connections/accounts/${encodeURIComponent(id)}`,
  assistant: (id: string) => `/app/connections/assistants/${encodeURIComponent(id)}`,
  allow: (id: string) => `/app/connections/assistants/${encodeURIComponent(id)}/allow`,
  activity: () => '/app/activity',
  account: () => '/app/account',
};

/** Sign-in may only return to these fixed paths; details fall back to their place. */
export function returnPath(path: string) {
  const r = parse(path);
  switch (r.page) {
    case 'person':
    case 'template':
    case 'permission':
    case 'sent':
    case 'list':
      return PEOPLE;
    case 'links':
      return r.dir === 'out' ? listPath.out + '/links' : listPath.in;
    case 'request':
    case 'review':
    case 'question':
    case 'share':
      return HOME;
    case 'legal':
      return '/app/' + r.doc;
    case 'entry':
      return '/app/activity';
    case 'connection':
      return '/app/connections';
    case 'assistant':
      return '/app/agents';
    case 'allow':
      return /^[0-9a-f-]{36}$/.test(r.id) ? paths.allow(r.id) : '/app/connections';
    default:
      return '/app/' + r.page;
  }
}

/**
 * Where an old address lives now. Your embassies was home, held the Waiting
 * tab and addressed its details under /app/embassies; they moved to Home and
 * You share. A waiting item's focus link goes to Home, which opens its page.
 */
export function modernPath(pathname: string, search: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/app';
  const q = new URLSearchParams(search);
  const target = legacy[path];
  if (target) return target + search;
  if (path === '/app/embassies') {
    const tab = q.get('tab');
    q.delete('tab');
    q.delete('order');
    if (tab === 'waiting' || (!tab && !q.has('grant') && !q.has('account'))) {
      const focus = q.get('focus');
      return HOME + (focus ? '?' + new URLSearchParams({ focus }).toString() : '');
    }
    const s = q.toString();
    return PEOPLE + (s ? '?' + s : '');
  }
  const old = path.match(/^\/app\/embassies\/(requests|reviews)\/(.+)$/);
  if (old) return `/app/${old[1]}/${old[2]}`;
  if (path.startsWith('/app/embassies/'))
    return listPath.out + path.slice('/app/embassies'.length) + search;
  return null;
}
