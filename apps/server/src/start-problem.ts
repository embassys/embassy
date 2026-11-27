/**
 * A setting the self-hoster has to fix before the server can start. Its
 * message names the setting, never a value, so the page a visitor sees when
 * the server cannot start shows it (`./serve.ts`). Any other start error may
 * carry an address, a host name or a provider's words, so visitors get a
 * general message and only the log has the error.
 */
export class StartProblem extends Error {
  override name = 'StartProblem';
}
