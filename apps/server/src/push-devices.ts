/**
 * The phone installs registered for push (`/v1/push-devices`): this server
 * keeps each install's key and seals what it sends (RFC 8291). Through
 * central's relay (D145) it keeps the relay's handle, never the provider's
 * token; with a deployment's own keys (D143) it keeps the token. See
 * `./routes/push-devices.ts` for registering.
 */
import type { Storage } from '@embassys/storage';
import { PUSH_PROVIDER, type ResolvedClients } from './clients.ts';
import { sessionHash } from './hashing.ts';
import type { PushChannel, PushPlatform, PushTarget } from './push/index.ts';

export class PushDevices {
  private readonly storage: Storage;
  private readonly channel: PushChannel | null;
  private readonly clients: Pick<ResolvedClients, 'mobileApps'>;

  constructor(
    storage: Storage,
    channel: PushChannel | null,
    clients: Pick<ResolvedClients, 'mobileApps'>,
  ) {
    this.storage = storage;
    this.channel = channel;
    this.clients = clients;
  }

  /**
   * Whether an app may register with this provider: one of the deployment's
   * phone apps on its platform (D112).
   */
  knows(provider: PushPlatform, appId: string): boolean {
    return this.clients.mobileApps.some(
      (app) => PUSH_PROVIDER[app.platform] === provider && app.bundleId === appId,
    );
  }

  /** Whether this server can push to installs on this platform. */
  sends(provider: PushPlatform): boolean {
    return this.channel?.platforms.includes(provider) ?? false;
  }

  /** What to keep for an install: the relay's handle, or the token itself. */
  async register(target: PushTarget): Promise<{ token: string } | { refused: string }> {
    if (!this.channel?.register) return { token: target.token };
    return this.channel.register(target);
  }

  /** Tells the channel these installs are gone here. */
  async forget(tokens: string[]): Promise<void> {
    for (const token of tokens) await this.channel?.forget?.(token);
  }

  /** Removes the devices a phone session registered, when it signs out. */
  async signedOut(token: string): Promise<void> {
    const removed = await this.storage.system.pushDevices.removeSession(await sessionHash(token));
    await this.forget(removed.map((device) => device.token));
  }
}
