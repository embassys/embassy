// A lightweight history router on `window.history` + `useSyncExternalStore`:
// pages call `navigate`, `Link`, `useLocation`, `useSearch` and `useSearchParam`
// with full `/app/...` addresses, and `parse` names the place an address shows.
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';
import { modernPath, parse, paths, returnPath, type Route } from './paths';

export { modernPath, parse, paths, returnPath, type Route };

const HOME = '/app/home';
const listeners = new Set<() => void>();
let listening = false;

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (!listening && typeof window !== 'undefined') {
    window.addEventListener('popstate', notify);
    listening = true;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function currentHref(): string {
  return typeof window === 'undefined' ? HOME : location.pathname + location.search;
}

/** Go to a full `/app/...` address, as a click on a link would. */
export function navigate(to: string, { replace = false } = {}) {
  if (typeof window === 'undefined') return;
  if (!to.startsWith('/app')) {
    location.assign(to);
    return;
  }
  if (replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  notify();
  window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
}

/** The current address as the app sees it: the full path and the query. */
export function useLocation() {
  const href = useSyncExternalStore(subscribe, currentHref, () => HOME);
  const q = href.indexOf('?');
  const path = q >= 0 ? href.slice(0, q) : href;
  const search = q >= 0 ? href.slice(q) : '';
  return { path, search };
}

/** Current URL search params as a plain string record. */
export function useSearch(): Record<string, string> {
  const { search } = useLocation();
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(search)) out[key] = value;
  return out;
}

export function Link({
  to,
  onClick,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={go} {...rest} />;
}

/** Search parameters kept in the address, so views and filters survive reloads. */
export function useSearchParam(name: string, fallback: string): [string, (v: string) => void] {
  const { path, search } = useLocation();
  const value = new URLSearchParams(search).get(name) ?? fallback;
  const set = (v: string) => {
    const q = new URLSearchParams(location.search);
    if (v === fallback) q.delete(name);
    else q.set(name, v);
    const s = q.toString();
    history.replaceState(null, '', path + (s ? '?' + s : ''));
    notify();
  };
  return [value, set];
}
