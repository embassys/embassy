/**
 * Who asks, as the server checked it, shown next to the name they chose in a
 * request's email, push and page (D139): a name is free text, so anyone can
 * call themselves "Your bank". Someone with an account here is shown with the
 * address they sign in with; someone on another server with their address
 * there (`bob@acme`), which their server's signature vouches for, never an
 * email that server claims.
 */
import { isStandIn, type Account } from '@embassys/auth';

export interface Asker {
  /** The name they chose, without the server a stand-in's name carries. */
  name: string;
  /** Their sign-in address here, or `handle@server`; null when neither is confirmed. */
  address: string | null;
  /** Their server, when it is another one; null for someone here. */
  server: string | null;
}

export function askerOf(account: Account): Asker {
  if (isStandIn(account) && account.username) {
    const server = account.username.slice(account.username.indexOf('@') + 1);
    // A stand-in is named "Bob · acme" (`Accounts.standIn`).
    const suffix = ` · ${server}`;
    const name = account.name.endsWith(suffix)
      ? account.name.slice(0, -suffix.length)
      : account.name;
    return { name: name || account.username, address: account.username, server };
  }
  return {
    name: account.name || account.username || account.email,
    address: account.emailVerified ? account.email : null,
    server: null,
  };
}
