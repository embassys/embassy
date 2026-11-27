/** Assistants a person disconnected, and assistants of people on other servers. */
import type { Id } from './ids.ts';

/**
 * When an assistant a person let in stopped or started working. An assistant is
 * an OAuth client the person consented to; this row exists once they
 * disconnected it, or once its tokens were cut off when they changed or reset
 * their password (D227).
 */
export interface AssistantCredential {
  userId: Id<'user'>;
  clientId: string;
  /** Set while the person has it disconnected. */
  revokedAt: Date | null;
  /**
   * Tokens issued before this are refused: it was allowed again, or the
   * person's password changed since (D227).
   */
  authorizedAfter: Date | null;
}

export interface AssistantCredentialStore {
  /** A person's assistants they ever disconnected or had cut off. */
  list(userId: Id<'user'>): Promise<AssistantCredential[]>;
  get(userId: Id<'user'>, clientId: string): Promise<AssistantCredential | null>;
  /** Disconnects it from `at`; one already disconnected keeps its earlier time. */
  revoke(userId: Id<'user'>, clientId: string, at: Date): Promise<void>;
  /**
   * Lets a disconnected assistant work again: tokens issued since it was
   * disconnected work, earlier ones stay refused. False when it was not
   * disconnected.
   */
  allow(userId: Id<'user'>, clientId: string): Promise<boolean>;
  /**
   * Refuses its tokens issued before `at` without disconnecting it (D227):
   * the assistant signs in again and works as before. The cutoff moves on to
   * `at`, never back, and a disconnect stays as it was.
   */
  cutOff(userId: Id<'user'>, clientId: string, at: Date): Promise<void>;
}

/**
 * The key pair an assistant got when it signed in (D198). Only the public
 * half is kept: the private half travels inside the assistant's own tokens,
 * which the server issues and does not store, so what is locked to this key
 * opens only during that assistant's calls.
 */
export interface AgentKey {
  id: Id<'agentKey'>;
  userId: Id<'user'>;
  /** The assistant's OAuth client ID. */
  clientId: string;
  /** The X25519 public key, base64url. */
  publicKey: string;
  createdAt: Date;
  /** When it was last carried into new tokens, at a refresh. */
  usedAt: Date;
}

export interface AgentKeyStore {
  add(key: { userId: Id<'user'>; clientId: string; publicKey: string }): Promise<AgentKey>;
  get(id: Id<'agentKey'>): Promise<AgentKey | null>;
  /** A person's assistants' keys, or one assistant's, newest first. */
  list(userId: Id<'user'>, clientId?: string): Promise<AgentKey[]>;
  /** Notes that it was carried into new tokens. */
  used(id: Id<'agentKey'>, at: Date): Promise<void>;
  /**
   * Deletes one assistant's keys, with every copy of an account key locked
   * to them, as it is disconnected; says how many keys went.
   */
  remove(userId: Id<'user'>, clientId: string): Promise<number>;
}

/**
 * An assistant of a person on another server, as this server knows it: its ID on their server, and its stand-in
 * here, whose client ID is `remote:<id>`.
 */
export interface RemoteAssistant {
  id: Id<'remoteAssistant'>;
  /** The person's stand-in account here. */
  userId: Id<'user'>;
  /** The assistant's ID on the person's own server. */
  remoteId: string;
  name: string;
  createdAt: Date;
}

export interface RemoteAssistantStore {
  /**
   * The stand-in for the assistant `remoteId` of the stand-in account
   * `userId`, made on first contact; its name is kept to what was given.
   */
  ensure(userId: Id<'user'>, remoteId: string, name: string): Promise<RemoteAssistant>;
  get(id: Id<'remoteAssistant'>): Promise<RemoteAssistant | null>;
}
