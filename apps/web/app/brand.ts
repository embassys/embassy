// The name and look the app shows people (D89, D113): the server's name in
// the brand type, unless the deployment's build (`createAppRouter(routes,
// { brand })`) or the deployment's server (`brand` in `/app/api/setup` and
// `/app/api/sign-in`) names a brand. Embassys' wordmark is drawn only for
// `wordmark: EMBASSYS_WORDMARK`.
import type { Brand } from "@embassys/contracts";

export type { Brand };

/** The brand before the server is named (before setup): the software's name. */
export const DEFAULT_BRAND: Brand = { name: "Embassy" };

let built: Partial<Brand> = {};
let served: Partial<Brand> = {};
let serverName: string | null = null;

/** The server's name, the brand's name when nothing names a brand (D113); undefined when not known. */
export function setServerName(name: string | null | undefined) {
  if (name !== undefined) serverName = name;
}

/** The brand a deployment's own build names; set by `createAppRouter`. */
export function setBuildBrand(brand: Partial<Brand> | undefined) {
  built = brand ?? {};
}

/**
 * The brand the server names, which wins over the build's. A deployment has
 * one, the same for every visitor, so it is kept for the whole app (on the
 * server too) for text written outside React, such as error messages.
 */
export function setServedBrand(brand: Partial<Brand> | undefined) {
  if (brand) served = brand;
}

/** The brand now: the server's, else the build's, else the server's name. */
export function brand(): Brand {
  return { ...DEFAULT_BRAND, ...(serverName ? { name: serverName } : {}), ...built, ...served };
}

/** Whether the deployment names a brand, by its build or its server, rather than the app using the server's name. */
export function brandNamed(): boolean {
  return Object.keys(built).length > 0 || Object.keys(served).length > 0;
}

/**
 * The brand, for a component. The root route sets the server's before any
 * page renders, so this reads the same on the server and in the browser.
 */
export function useBrand(): Brand {
  return brand();
}

/** A page's title in the browser's tab: `Embassys · Home`. */
export const titled = (title?: string) => (title ? `${brand().name} · ${title}` : brand().name);
