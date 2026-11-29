/**
 * Where people and apps are sent: the web app's pages and the sign-in entry
 * points the Embassys apps call. The server builds one `AppLinks` for its address
 * and hands it to the MCP server, sign-in and the federation handshake, so
 * their links agree, and a deployment that serves its pages elsewhere can
 * give its own. Every link is an absolute URL.
 */
export interface AppLinks {
  /** Home: where a signed-in person lands. */
  home(): string;
  /** Activity: what was used, by whom. */
  activity(): string;
  /** The person's own account. */
  account(): string;
  /** Accounts: where the owner connects an account or connects one again. */
  connections(): string;
  /** The first admin's setup. */
  setup(): string;
  /** Where the admin recovers the server with its recovery key. */
  recover(): string;
  /** Where an invite link lands, with its token. */
  invite(token: string): string;
  /** A request the owner decides (a tool answer's `approve_url`). */
  request(id: string): string;
  /** A request as the one who asked sees it. */
  sharedRequest(id: string): string;
  /** A held read or write the owner or the user confirms (`review_url`). */
  review(id: string): string;
  /** A permission the user holds, as the one who asked for it (`permission_url`). */
  sharedPermission(id: string): string;
  /** A question to the owner's agents that they approve (D259); Home where a deployment has no page for it. */
  question?(id: string): string;
  /** Where the owner allows a disconnected assistant again (`allow_url`). */
  allowAssistant(credentialId: string): string;
  /** Agents: the user's assistants, each with what it may use of their own data (D187). */
  agents(): string;
  /** Server admin. */
  admin(): string;
  /** People, on one side: who sees the user's data (`owner`) or who shares theirs (`requester`). */
  access(role: 'owner' | 'requester'): string;
  /** The sign-in page. */
  login(): string;
  /** Where the user lets an assistant in. */
  consent(): string;
  /** Where a password reset link lands. */
  resetPassword(): string;
  /** The apps' web sign-in, which goes on to `login()` (the handshake's `web_login`). */
  webLogin(): string;
  /** Where the phone apps start signing in (the handshake's `mobile_start`). */
  mobileStart(): string;
}

/** The server's own pages at `publicUrl`, where its web app serves them. */
export function appLinks(publicUrl: string): AppLinks {
  const base = publicUrl.replace(/\/+$/, '');
  const app = (path: string) => `${base}/app/${path}`;
  return {
    home: () => app('home'),
    activity: () => app('activity'),
    account: () => app('account'),
    connections: () => app('connections'),
    setup: () => app('setup'),
    recover: () => app('recover'),
    invite: (token) => app(`invite/${encodeURIComponent(token)}`),
    request: (id) => app(`requests/${encodeURIComponent(id)}`),
    sharedRequest: (id) => app(`shared/requests/${encodeURIComponent(id)}`),
    review: (id) => app(`reviews/${encodeURIComponent(id)}`),
    sharedPermission: (id) => app(`shared/permissions/${encodeURIComponent(id)}`),
    question: (id) => app(`questions/${encodeURIComponent(id)}`),
    allowAssistant: (credentialId) => app(`connections/assistants/${credentialId}/allow`),
    agents: () => app('agents'),
    admin: () => app('admin'),
    access: (role) => app(role === 'owner' ? 'people?side=yours' : 'people?side=theirs'),
    login: () => app('login'),
    consent: () => app('consent'),
    resetPassword: () => app('reset-password'),
    webLogin: () => `${base}/auth/login`,
    mobileStart: () => `${base}/auth/mobile/start`,
  };
}

/** `link` as a path when it is on the server at `publicUrl`, for redirects and the handshake; else unchanged. */
export function onServer(link: string, publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, '');
  return link.startsWith(`${base}/`) ? link.slice(base.length) : link;
}
