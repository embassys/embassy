/** Pages of the web app a link may lead back to after signing in. */

/** A page of the app (`/app` or under it), never another site or an odd path. */
const APP_PATH = /^\/app(\/[\w./?=&%-]*)?$/;

/** The page of the app `value` names, or undefined when it names anything else. */
export function appPath(value: string | undefined): string | undefined {
  return value && APP_PATH.test(value) && !value.includes('//') ? value : undefined;
}
