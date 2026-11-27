/**
 * Other servers' signing keys as this server first saw them (D205): the
 * first key a server shows is pinned, and a different one shown later is
 * kept as refused until the admin trusts it.
 */

/** One key of another server, by its key ID. */
export interface PeerKey {
  server: string;
  kid: string;
  publicKey: string;
  /** `pinned` is trusted; `refused` was shown later and is not, until the admin trusts it. */
  status: 'pinned' | 'refused';
  /** Whether the server's answers came signed with a pinned key. */
  signs: boolean;
  /** When this key was last shown. */
  seenAt: Date;
}

export interface PeerKeyStore {
  /** A server's keys, pinned first. */
  keys(server: string): Promise<PeerKey[]>;
  /** Pins a key, or notes when a pinned one was seen; a refused one stays refused. */
  pin(server: string, kid: string, publicKey: string, at: Date): Promise<void>;
  /** Keeps a key that differs from the pinned ones as refused, noting when it was seen. */
  refuse(server: string, kid: string, publicKey: string, at: Date): Promise<void>;
  /** Notes that the server signs its answers, so an unsigned one is refused from now on. */
  signs(server: string): Promise<void>;
  /** The servers with a refused key, by name. */
  changed(): Promise<PeerKey[]>;
  /**
   * The admin trusts a server's refused keys: they become its pinned ones
   * and the old ones go, in one write. False when it has none refused.
   */
  trust(server: string): Promise<boolean>;
}
