/**
 * Where an assistant's authorization resumes after "Use another account":
 * signing out may go through the provider's own logout, which comes back
 * only to an address registered with it (WorkOS falls back to its default
 * sign-out redirect for any other), so the restarted sign-in page cannot
 * ride on the return address. The server keeps it for ten minutes in a
 * cookie of its own instead, and the sign-in page picks it up however the
 * browser comes back to it.
 */
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

export const RESUME_COOKIE = 'embassy_resume';
const RESUME_SECONDS = 600;

/** A restarted sign-in page for an assistant: the login page with a signed request. */
function isResumable(value: string, loginPath: string): boolean {
  return (
    value.startsWith(`${loginPath}?`) &&
    !value.includes('//') &&
    new URLSearchParams(value.slice(loginPath.length + 1)).has('sig')
  );
}

/** Remembers where to resume, on the response that signs the browser out. */
export function rememberResume(c: Context, value: string, loginPath: string, secure: boolean) {
  if (!isResumable(value, loginPath)) return;
  setCookie(c, RESUME_COOKIE, value, {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    maxAge: RESUME_SECONDS,
  });
}

/**
 * The sign-in page to resume at, once: when the browser comes back to the
 * sign-in page without an assistant's signed request of its own.
 */
export function takeResume(c: Context, loginPath: string): string | null {
  const value = getCookie(c, RESUME_COOKIE);
  if (!value) return null;
  deleteCookie(c, RESUME_COOKIE, { path: '/' });
  if (new URLSearchParams(new URL(c.req.url).search).has('sig')) return null;
  return isResumable(value, loginPath) ? value : null;
}
