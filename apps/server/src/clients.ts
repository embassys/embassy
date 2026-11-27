/**
 * The apps and services outside the server that it speaks to, and the
 * identifiers they know it by (D112): the phone apps (their platforms,
 * bundle IDs and callback schemes), the header they send their session in,
 * the central the server joins, and the prefix of share-link tokens. Each
 * default is today's value, Embassys' apps and central, so a server that
 * names none keeps working with them; what the apps already send (the
 * `X-Envoy-Mobile-Session` header, `envoy_link_` tokens) is accepted
 * whatever a deployment names. See docs/compatibility.md.
 */
import { LINK_TOKEN_SCHEME } from '@embassys/core';
import { StartProblem } from './start-problem.ts';

export type MobilePlatform = 'ios' | 'android';

/** A phone app that signs in to the server and registers for push. */
export interface MobileApp {
  platform: MobilePlatform;
  /** Its bundle ID (iOS) or application ID (Android): the `app_id` it registers for push with. */
  bundleId: string;
  /** The scheme of its callbacks: sign-in returns to `<scheme>://auth`, connecting to `<scheme>://connection`. */
  callbackScheme: string;
  /**
   * Its page in the App Store or Google Play (https), which a request emailed
   * to a guest links to (D129). Embassys central sends only pages on
   * apps.apple.com, testflight.apple.com or play.google.com.
   */
  storeUrl?: string | undefined;
}

/** The central the server joins, for the directory, the push relay and email (D49). */
export interface Central {
  /** Its address, such as `https://central.embassys.ai`. */
  url: string;
  /** Its name in the admin's messages, such as `Embassys`. */
  name: string;
}

/** `createEmbassy`'s `clients`: each left out is today's value. */
export interface Clients {
  /** The phone apps; Embassys' iPhone and Android apps when left out. */
  mobileApps?: readonly MobileApp[] | undefined;
  /** The header phone apps send their session in; `x-envoy-mobile-session`, which is always accepted. */
  sessionHeader?: string | undefined;
  /**
   * The central the server joins; Embassys central (`EMBASSYS_CENTRAL_URL`)
   * when left out, none with null: the server then has no federation, push relay
   * or email through central.
   */
  central?: Central | null | undefined;
  /** What new share-link tokens start with, before `_`; `envoy_link`, which is always accepted. */
  linkTokenPrefix?: string | undefined;
  /**
   * The web apps of other deployments that may sign people in here and call
   * this server from the browser (D152), by origin; Embassys' web app when left
   * out, none with an empty list.
   */
  webApps?: readonly string[] | undefined;
}

/** Embassys' phone apps, with the IDs and callback schemes they are built with. */
export const EMBASSYS_APPS: readonly MobileApp[] = [
  { platform: 'ios', bundleId: 'ai.embassys.app', callbackScheme: 'com.embassys.ios' },
  { platform: 'android', bundleId: 'ai.embassys.app', callbackScheme: 'ai.embassys.envoy' },
];

/** The header the Embassys phone apps send their session in, always accepted (docs/compatibility.md). */
export const ENVOY_SESSION_HEADER = 'x-envoy-mobile-session';

/** Embassys' web app, which may sign in to any server that names no web apps of its own (D152). */
export const EMBASSYS_WEB_APPS: readonly string[] = [
  'https://app.embassys.ai',
  'https://staging.embassys.ai',
];

/** Embassys central's name. */
export const EMBASSYS_CENTRAL_NAME = 'Embassys';

/** Embassys central's address, the central a server joins unless its deployment names another. */
export const EMBASSYS_CENTRAL_URL = 'https://central.embassys.ai';

/** The clients with every default filled in. */
export interface ResolvedClients {
  mobileApps: readonly MobileApp[];
  /** The headers a phone's session is read from: the deployment's, then `x-envoy-mobile-session`. */
  sessionHeaders: readonly string[];
  central: Central | null;
  linkTokenPrefix: string;
  /** Other deployments' web apps allowed to sign in here, as bare origins (D152). */
  webApps: readonly string[];
}

const SCHEME = /^[a-z][a-z0-9+.-]*$/;
const HEADER = /^[a-z0-9][a-z0-9-]*$/;
const PREFIX = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
/** Headers that carry something else, never a phone's session. */
const TAKEN_HEADERS = new Set(['authorization', 'cookie', 'host', 'origin', 'content-type']);

/** The clients a deployment named, with today's values for the rest; a problem stops the start. */
export function resolveClients(given: Clients = {}): ResolvedClients {
  const problems: string[] = [];
  const mobileApps = given.mobileApps ?? EMBASSYS_APPS;
  for (const app of mobileApps) {
    if (app.platform !== 'ios' && app.platform !== 'android')
      problems.push(`clients.mobileApps: ${String(app.platform)} is not ios or android`);
    if (!app.bundleId.trim()) problems.push('clients.mobileApps: a bundleId is empty');
    const scheme = app.callbackScheme.toLowerCase();
    if (!SCHEME.test(scheme) || ['http', 'https', 'javascript', 'data'].includes(scheme))
      problems.push(`clients.mobileApps: ${app.callbackScheme} is not an app's URL scheme`);
    if (
      app.storeUrl !== undefined &&
      (!URL.canParse(app.storeUrl) || new URL(app.storeUrl).protocol !== 'https:')
    )
      problems.push(`clients.mobileApps: ${app.storeUrl} is not an https address`);
  }
  const header = (given.sessionHeader ?? ENVOY_SESSION_HEADER).toLowerCase();
  if (!HEADER.test(header) || TAKEN_HEADERS.has(header))
    problems.push(`clients.sessionHeader: ${given.sessionHeader} is not a header of its own`);
  const central =
    given.central === undefined
      ? { url: EMBASSYS_CENTRAL_URL, name: EMBASSYS_CENTRAL_NAME }
      : given.central;
  if (central) {
    if (!URL.canParse(central.url) || !/^https?:$/.test(new URL(central.url).protocol))
      problems.push('clients.central.url must be an http(s) address');
    if (!central.name.trim()) problems.push('clients.central.name is empty');
  }
  const linkTokenPrefix = given.linkTokenPrefix ?? LINK_TOKEN_SCHEME;
  if (!PREFIX.test(linkTokenPrefix) || linkTokenPrefix.length > 32)
    problems.push(
      'clients.linkTokenPrefix must be lowercase letters and digits, in words joined by _',
    );
  const webApps = (given.webApps ?? EMBASSYS_WEB_APPS).map((address) => {
    const origin = URL.canParse(address) ? new URL(address).origin : 'null';
    if (origin === 'null' || origin !== address.replace(/\/+$/, '') || !/^https?:/.test(origin))
      problems.push(`clients.webApps: ${address} is not an http(s) origin`);
    return origin;
  });
  if (problems.length) throw new StartProblem(`Invalid clients:\n- ${problems.join('\n- ')}`);
  return {
    webApps,
    mobileApps,
    sessionHeaders: [...new Set([header, ENVOY_SESSION_HEADER])],
    central: central ? { url: central.url.replace(/\/+$/, ''), name: central.name } : null,
    linkTokenPrefix,
  };
}

/** The phone session a request presents, in the deployment's header or `x-envoy-mobile-session`. */
export function phoneSession(
  headers: { get(name: string): string | null },
  clients: Pick<ResolvedClients, 'sessionHeaders'>,
): string | undefined {
  for (const name of clients.sessionHeaders) {
    const value = headers.get(name);
    if (value !== null) return value;
  }
  return undefined;
}

/** The app that runs on a platform; the first when several do. */
export function appOn(
  clients: Pick<ResolvedClients, 'mobileApps'>,
  platform: MobilePlatform,
): MobileApp | undefined {
  return clients.mobileApps.find((app) => app.platform === platform);
}

/**
 * Where the browser hands control back to an app: `<scheme>://auth` or
 * `<scheme>://connection`; `<scheme>://sign-in` opens an agent's sign-in
 * ask in the app (D231).
 */
export function appCallback(app: MobileApp, kind: 'auth' | 'connection' | 'sign-in'): string {
  return `${app.callbackScheme}://${kind}`;
}

/** The push provider a platform's apps register with. */
export const PUSH_PROVIDER: Record<MobilePlatform, 'apns' | 'fcm'> = {
  ios: 'apns',
  android: 'fcm',
};
