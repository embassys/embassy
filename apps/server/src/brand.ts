/**
 * The brand a server shows people (D89, D100, D113): the deployment's
 * (`createEmbassy`'s `brand`), a headless server's `EMBASSY_BRAND_*` variables, or
 * the server's own name, set in the brand type. Only a brand the deployment
 * names is sent to the web app as `brand`, so a deployment's own build of the
 * app keeps its brand over the server's name.
 */
import type { Brand } from '@embassys/contracts';

/** The software's name, for a server with no name yet (before setup). */
export const SOFTWARE_NAME = 'Embassy';

/** The brand's fields and what each may be. */
const ADDRESSES = ['wordmark', 'favicon', 'stylesheet'] as const;

/** A path on this server, or an https:// address. */
function address(value: string): boolean {
  if (value.startsWith('/')) return !value.startsWith('//');
  return URL.canParse(value) && new URL(value).protocol === 'https:';
}

/** What is wrong with a brand, each problem naming the field as `name` makes it. */
export function brandProblems(
  brand: Partial<Brand>,
  name: (field: keyof Brand) => string,
): string[] {
  const problems: string[] = [];
  if (brand.name !== undefined && (!brand.name.trim() || brand.name.length > 80))
    problems.push(`${name('name')} must be 1 to 80 characters`);
  if (
    brand.description !== undefined &&
    (!brand.description.trim() || brand.description.length > 300)
  )
    problems.push(`${name('description')} must be 1 to 300 characters`);
  for (const field of ADDRESSES) {
    const value = brand[field];
    if (value !== undefined && !address(value))
      problems.push(`${name(field)} must be a path on the server or an https address`);
  }
  if (
    brand.appUrl !== undefined &&
    !(URL.canParse(brand.appUrl) && new URL(brand.appUrl).protocol === 'https:')
  )
    problems.push(`${name('appUrl')} must be an https address`);
  return problems;
}

/** The brand a settings row shows, and whether the deployment named one. */
export function resolveBrand(
  given: Partial<Brand> | undefined,
  fromEnv: Partial<Brand> | null | undefined,
  serverName: string | null,
): { brand: Brand; named: boolean } {
  const named: Partial<Brand> = Object.fromEntries(
    Object.entries({ ...fromEnv, ...given }).filter(([, value]) => value !== undefined),
  );
  return {
    brand: { ...named, name: named.name ?? serverName ?? SOFTWARE_NAME },
    named: Object.keys(named).length > 0,
  };
}
