/**
 * Page cursors for reads, sealed and bound to the read that issued them.
 *
 * A cursor is the server's vault sealing (AES-256-GCM) of each account's own
 * provider page token, by connection ID, with what the read was issued for:
 * the permission it ran under (or the owner, for a run under none), the
 * person and the assistant that asked, and a fingerprint of the capability,
 * its inputs without the cursor (page size included) and the
 * accounts it read. Nobody can read or edit the page tokens inside, and a
 * cursor presented by another caller or with other inputs is refused rather
 * than silently restarted, with the client API's codes and wording:
 *
 * - `cursor_invalid`: malformed, edited, from another server, or older than
 *   15 minutes from the read's first page (the clock is carried, so paging
 *   does not extend it);
 * - `cursor_mismatch:grant`, `:credential` (another person or assistant),
 *   `:query` (other inputs or other accounts) and `:binding` (the accounts it
 *   continues are no longer read).
 */
import type { Id } from '@embassys/storage';
import * as z from 'zod';
import { canonical, digest } from './canonical.ts';
import { AccessError } from './errors.ts';
import { SEALED } from './sealed.ts';
import { SealedValueError, Vault, type Box } from './vault.ts';

/** How long a read can be paged from its first page. */
export const CURSOR_TTL_SECONDS = 15 * 60;
/** The longest cursor accepted; anything longer is refused unopened. */
const MAX_LENGTH = 65536;
const VERSION = 1;

/** Who and what a cursor is issued for. */
export interface CursorBinding {
  /** The permission the read runs under, or `owner:<id>` for a run under none. */
  grant: string;
  /** The person whose assistant asked. */
  person: string;
  /** The assistant (OAuth client ID) that asked. */
  client: string;
  /** `cursorFingerprint` of the read. */
  fingerprint: string;
}

/** A cursor's content once it opened. */
export interface CursorState extends CursorBinding {
  /** Each account's provider page token, by connection ID. */
  positions: Record<string, string>;
  /** When the read's first page ran, in seconds. */
  started: number;
}

/** What a cursor seals: its version, binding (grant, person, client, fingerprint), positions and clock. */
const payload = z.object({
  v: z.number(),
  g: z.string(),
  p: z.string(),
  c: z.string(),
  f: z.string(),
  a: z
    .record(z.string(), z.string())
    .refine((positions) => Object.keys(positions).length > 0, 'no positions'),
  t: z.int(),
});
type Payload = z.infer<typeof payload>;

const invalid = (message: string) => new AccessError('cursor_invalid', message);

/** The read a cursor continues: the capability, its inputs without the cursor, and its accounts. */
export function cursorFingerprint(
  capability: string,
  input: Record<string, unknown>,
  accounts: string[],
): Promise<string> {
  return digest(canonical({ capability, input, accounts: [...accounts].sort() }));
}

/** The grant a run is bound to: its permission, or the owner for a run under none. */
export function grantOf(
  permissionId: Id<'permission'> | null | undefined,
  ownerId: Id<'user'>,
): string {
  return permissionId ?? `owner:${ownerId}`;
}

let ephemeral: Promise<Vault> | undefined;

type CursorBox = Box<Payload, void>;

/**
 * Seals and opens cursors. Left without a vault, it uses a key made for this
 * process: cursors then do not
 * outlive it. The server always passes its own vault.
 */
export class Cursors {
  private readonly box: Promise<CursorBox>;
  private readonly now: () => Date;

  constructor(vault: Vault | undefined, now: () => Date) {
    const sealing = vault
      ? Promise.resolve(vault)
      : (ephemeral ??= Vault.fromKey(Vault.generateKey()));
    this.box = sealing.then((v) => v.box(SEALED.cursor, payload));
    this.now = now;
  }

  private seconds(): number {
    return Math.floor(this.now().getTime() / 1000);
  }

  /** A cursor for these positions, or null when no account has more. */
  async issue(
    binding: CursorBinding,
    positions: Record<string, string>,
    started: number = this.seconds(),
  ): Promise<string | null> {
    if (Object.keys(positions).length === 0) return null;
    return (await this.box).seal({
      v: VERSION,
      g: binding.grant,
      p: binding.person,
      c: binding.client,
      f: binding.fingerprint,
      a: positions,
      t: started,
    });
  }

  /**
   * A cursor this server sealed, opened without checking what it is bound to
   * or its age; refused with `cursor_invalid` otherwise.
   */
  async open(token: string): Promise<CursorState> {
    if (token.length > MAX_LENGTH) throw invalid('cursor is malformed');
    let opened: Payload;
    try {
      opened = await (await this.box).open(token);
    } catch (error) {
      if (error instanceof SealedValueError && error.problem === 'forged')
        throw invalid('cursor signature does not verify');
      throw invalid('cursor is malformed');
    }
    if (opened.v !== VERSION) throw invalid('cursor version is not supported');
    const { g, p, c, f, a, t } = opened;
    return { grant: g, person: p, client: c, fingerprint: f, positions: a, started: t };
  }

  /**
   * A cursor checked before it is used: sealed by this
   * server, within its time, and issued for this grant, caller and read.
   */
  async parse(token: string, expected: CursorBinding): Promise<CursorState> {
    const state = await this.open(token);
    const age = this.seconds() - state.started;
    if (age < -60 || age > CURSOR_TTL_SECONDS)
      throw invalid('cursor has expired; start the read again');
    if (state.grant !== expected.grant)
      throw new AccessError('cursor_mismatch:grant', 'cursor was issued for a different grant');
    if (state.person !== expected.person || state.client !== expected.client)
      throw new AccessError('cursor_mismatch:credential', 'cursor was issued to a different agent');
    if (state.fingerprint !== expected.fingerprint)
      throw new AccessError(
        'cursor_mismatch:query',
        'cursor was issued for different query parameters; start the read again with these parameters',
      );
    return state;
  }
}

/** The refusal for a cursor whose accounts this read no longer covers. */
export function bindingChanged(): AccessError {
  return new AccessError('cursor_mismatch:binding', 'connection changed; restart this read');
}
