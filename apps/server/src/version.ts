/**
 * Embassy's version, the repository's (the root `package.json`): a bundle
 * built for a deployment carries the value it was built with, and tests and
 * development read the same file.
 */
import { version } from '../../../package.json';

export const SOFTWARE_VERSION: string = version;
