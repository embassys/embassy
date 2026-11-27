/**
 * The boundary between a tenant and everything outside it.
 *
 * Core, API and MCP code depend only on the `Federation` interface: the
 * central directory, push relay, email API and reports (`central`), signed calls to other tenants
 * (`peers`) and checks on calls from them (`inbound`). A protocol is one
 * implementation of that interface. Today there is one, `embassys-tenant/1`
 * (Ed25519 keys, RFC 9421 signatures, see `./v1.ts`); a later protocol is a
 * second implementation chosen in `createFederation`, so changing the protocol
 * never touches the rest of the code.
 */
import type { Mail } from '@embassys/mail';
import type { NonceStore } from '@embassys/storage';
import type { DirectoryEntry } from './directory.ts';
import type { Bytes } from './encoding.ts';
import type { AuthPaths, HandshakeV1 } from './handshake.ts';
import type { SigningKey } from './keys.ts';
import type { Signed } from './signing.ts';

/** This server as the federation protocol names it (its `tenant`). */
export interface ServerIdentity {
  name: string;
  displayName: string;
  /** Bare HTTPS origin, for example `https://acme.example.com`. */
  publicUrl: string;
  signingKey: SigningKey;
  /** Public keys of rotated-out signing keys, still listed while they overlap. */
  previousPublicKeys: string[];
  acceptsExternal: boolean;
  softwareVersion: string | null;
  mcpUrl: string;
  /** What this tenant supports, so apps can hide what an older one can't do. */
  features: string[];
  /** Where the phone and web apps start signing in, as the handshake advertises it; `DEFAULT_AUTH_PATHS` by default. */
  auth?: AuthPaths | undefined;
}

export type PushPlatform = 'apns' | 'fcm';

/** A phone install as a tenant registers it at central's push relay: the provider's token, for one tenant. */
export interface DeviceRegistration {
  platform: PushPlatform;
  appId: string;
  environment: 'production' | 'development';
  token: string;
}

/** A push the tenant already sealed for one device (RFC 8291). */
export interface RelayedPush {
  id: string;
  action: 'show' | 'clear';
  /** Ciphertext for this device only; the relay never sees the plaintext. */
  sealed: Bytes;
  collapseId: string;
  /** `background` is a silent wake-up (a location or device-calendar ask). */
  level: 'time-sensitive' | 'active' | 'passive' | 'background';
  /** Shown only if the device cannot open the sealed text. */
  fallback: string;
  expiresAt: Date;
}

/** What the relay answered for one push, as Apple or Google answered it. */
export interface RelayResult {
  status: 'delivered' | 'retry' | 'invalid_device' | 'failed';
  code: number | null;
  reason: string | null;
}

/** A refusal or failure from central, with its machine-readable reason. */
export class CentralError extends Error {
  readonly reason: string;
  readonly status: number;

  constructor(reason: string, status: number) {
    super(`${status} ${reason}`);
    this.reason = reason;
    this.status = status;
    this.name = 'CentralError';
  }
}

/** What central answered to an email: its ID and `queued` (or `suppressed`: every address bounced before). */
export interface SentMail {
  id: string;
  status: 'queued' | 'suppressed';
}

/** Why someone reported a person or a server to Embassys (D144). */
export const REPORT_CATEGORIES = ['spam', 'harassment', 'impersonation', 'scam', 'other'] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/**
 * A report to Embassys about a person or a server: who is reported, why,
 * and the reporter as an opaque keyed hash the server makes, so central can
 * count distinct reporters and never knows who they are.
 */
export interface AbuseReport {
  /** The reported server's name; this server's own for someone here. */
  server: string;
  /** The person's handle on that server; null for the server as a whole. */
  handle: string | null;
  category: ReportCategory;
  /** The reporter's own words, at most 1000 characters. */
  note: string | null;
  /** The keyed hash of who reports, 64 hex characters. */
  reporter: string;
  /** What was asked, when the report is about a request: its capability, such as `calendar.events`. */
  capability: string | null;
}

/**
 * Embassy's releases as central knows them (D147): the latest, and the
 * minimum a server must run to stay in the federation; null when central sets none.
 */
export interface Versions {
  latest: string | null;
  minimum: string | null;
}

/** Central's answer to a report: its ID, and `duplicate` when the same reporter sent it already today. */
export interface ReportReceipt {
  id: string;
  status: 'received' | 'duplicate';
}

/**
 * Embassys central: the tenant directory, the push relay, the email API and
 * abuse reports. Only central holds the Apple and Google keys Embassys' apps
 * need; a server pushes through its relay (D145).
 */
export interface CentralClient {
  /** Asks central to list this tenant. Central reads the handshake back from `publicUrl`. */
  register(input?: { contact?: string }): Promise<DirectoryEntry>;
  /** Has central re-read the handshake, after a move, key rotation or policy change. */
  sync(): Promise<DirectoryEntry>;
  /** The directory's entry for a tenant name, cached; null when there is none. */
  lookup(name: string): Promise<DirectoryEntry | null>;
  /** Registers a device with the relay: the handle that comes back is its token, sealed by central for this tenant. */
  registerDevice(device: DeviceRegistration): Promise<{ handle: string }>;
  /** Tells the relay a device is gone here, so it stops counting it. */
  forgetDevice(handle: string): Promise<void>;
  /** The latest release and central's minimum (`GET /v1/versions`), cached for an hour. */
  versions(): Promise<Versions>;
  /** Has the relay send one sealed push to the device behind `handle`, once. */
  sendPush(handle: string, push: RelayedPush): Promise<RelayResult>;
  /**
   * Has central email `mail` for this tenant through its email API
   * (`POST /v1/email/send`), from Embassys' address as "Embassys via <server>".
   * The tenant sends the kind as one of central's templates with its
   * parameters and central writes the message, in `@embassys/mail`'s wording;
   * central checks the tenant's signature and its owner's API key, that every
   * link is on the tenant's address, limits how much each tenant sends and
   * drops addresses that bounced. A refusal rejects with `CentralError`.
   */
  sendMail(mail: Mail): Promise<SentMail>;
  /**
   * Reports a person or a server to Embassys (`POST /v1/reports`), signed
   * with the owner's API key; a refusal rejects with `CentralError`.
   */
  report(report: AbuseReport): Promise<ReportReceipt>;
}

/**
 * Other servers' keys as this server first saw them (D205). The protocol
 * asks before it trusts a key the directory lists or a call was signed with;
 * the server keeps them and decides what a different one means.
 */
export interface PeerPins {
  /**
   * Whether `publicKey` (with key ID `kid`) may stand for `tenant`, after a
   * call or an answer was signed with it: the first key seen is pinned.
   */
  check(tenant: string, kid: string, publicKey: string): Promise<boolean>;
  /**
   * Whether the keys the directory lists for `tenant` include one pinned for
   * it, or none is pinned yet; asked before a call is sent there.
   */
  listed(tenant: string, keys: Readonly<Record<string, string>>): Promise<boolean>;
  /** Whether `tenant`'s answers came signed before, so an unsigned one is refused. */
  signs(tenant: string): Promise<boolean>;
  /** Notes that `tenant` signs its answers. */
  signed(tenant: string): Promise<void>;
}

/** Outgoing calls to another tenant, signed as this tenant. */
export interface PeerClient {
  call(tenant: string, path: string, init: { method: string; body?: unknown }): Promise<Response>;
}

/** Checks a call another tenant, or central itself, signed. */
export interface InboundVerifier {
  /**
   * Who signed `request`. `body` is the raw body already read from it. The
   * target URI is rebuilt from this tenant's own public URL, never the Host header.
   */
  verify(request: Request, body: Bytes): Promise<Signed>;
  /**
   * Checks that central signed `request` as `embassys-central`, with a key it
   * publishes at `/.well-known/embassys-central` and inside that key's window.
   */
  verifyCentral(request: Request, body: Bytes): Promise<Signed>;
  /**
   * The headers that sign this server's answer `body` to a call another
   * tenant signed, over the call's method and target (D205), so the asker
   * knows the answer is this server's.
   */
  signAnswer(request: Request, body: Bytes): Promise<Record<string, string>>;
}

/** Records nonces of verified calls so none can be replayed (the server's `NonceStore`). */
export type { NonceStore };

export interface Federation {
  readonly protocol: string;
  /** The body served at `/.well-known/embassys-tenant`. */
  handshake(): Promise<HandshakeV1>;
  readonly central: CentralClient;
  readonly peers: PeerClient;
  readonly inbound: InboundVerifier;
}
