/**
 * The repository's files, for the CASA tests that read source and docs. The
 * server package has no Node types (it runs on Workers too), so `node:fs` is
 * loaded by a name the compiler does not resolve and given the few types used.
 */
interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string): string[];
  existsSync(path: string): boolean;
  statSync(path: string): { isDirectory(): boolean };
}

const NODE_FS = 'node:fs';
const fs = (await import(/* @vite-ignore */ NODE_FS)) as NodeFs;

/** The repository's root folder. */
const ROOT = decodeURIComponent(new URL('../../../../', import.meta.url).pathname);

/** A file's text, by its path from the repository's root. */
export const readText = (path: string): string => fs.readFileSync(`${ROOT}${path}`, 'utf8');
/** The names in a folder, by its path from the repository's root. */
export const list = (path: string): string[] => fs.readdirSync(`${ROOT}${path}`);
/** Whether a path from the repository's root exists. */
export const exists = (path: string): boolean => fs.existsSync(`${ROOT}${path}`);
/** Whether a path from the repository's root is a folder. */
export const isFolder = (path: string): boolean => fs.statSync(`${ROOT}${path}`).isDirectory();
