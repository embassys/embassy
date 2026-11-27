// What a deployment's own build of the app adds (D69, D89): its brand, places
// in the header beside the app's, and contents for every page's head. Set by
// `createAppRouter`, once for the build, the same on the server and in the
// browser.
import type { Brand } from "@embassys/contracts";
import { setBuildBrand } from "./brand";

/** A place of the deployment's own in the header, after the app's four. */
export interface NavPlace {
  /** The page's address, under `/app`, such as `/app/billing`. */
  to: string;
  label: string;
  /** A shorter label for the second row on a phone; else `label`. */
  short?: string;
}

/** What every page's `<head>` gets, after the app's own (TanStack Router's head contents). */
export interface HeadOptions {
  meta?: Record<string, string>[];
  links?: Record<string, string>[];
}

export interface AppOptions {
  brand?: Partial<Brand>;
  nav?: NavPlace[];
  head?: HeadOptions;
}

let current: AppOptions = {};

export function setAppOptions(options: AppOptions = {}) {
  current = options;
  setBuildBrand(options.brand);
}

export const appOptions = (): AppOptions => current;
