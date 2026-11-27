/**
 * The assistants a person let in, as `/v1/credentials` lists them for the
 * apps' Home (the client API's `CredentialOut`). Each is an OAuth consent here; whether
 * its owner disconnected it is in `assistant_credentials`. Where each is
 * limited is in the permission routes (`/v1/credentials/{id}/limits`); the
 * routes are in `./routes/credentials.ts`.
 *
 * One agent can register more than one OAuth client: an agent that uses
 * dynamic client registration registers a new one each time it is added
 * again. Consents whose clients say they are the same agent (`agentKey`) are
 * one agent (D239): it is listed once, as its newest working registration,
 * and allowing a new registration makes it take the earlier one's place
 * (`replaceEarlier`).
 */
import type { AssistantConsent, EmbassyAuth } from '@embassys/auth';
import type { Id, RegisteredClient, Storage } from '@embassys/storage';
import { stableUuid } from './api.ts';

/** The id the apps know an assistant by, from its consent. */
export function credentialId(consentId: string): Promise<string> {
  return stableUuid('credential', consentId);
}

/** Loopback hosts a native app's redirect may name, on any port (RFC 8252 7.3). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where a redirect URI sends the person back, as far as it names the agent:
 * a web address's scheme and host (and port), any loopback address as one
 * (an app on the person's own computer picks a free port each time), and an
 * app's own scheme with its host.
 */
function redirectPlace(uri: string): string {
  if (!URL.canParse(uri)) return uri.trim().toLowerCase();
  const url = new URL(uri);
  if ((url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK.has(url.hostname))
    return 'loopback';
  return `${url.protocol}//${url.host}`.toLowerCase();
}

/** A name as two registrations of one agent would both give it: case, spacing and width aside. */
function plainName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Which agent a registered client is (D239), the same across its
 * registrations and different for different agents: what it calls itself
 * (its `software_id` when it gave one, otherwise its `client_name`), and
 * where its sign-ins go back to (the places of its redirect URIs). The
 * redirect URIs are what an agent cannot claim falsely, since a code is
 * only ever sent there; the name tells apart agents that share one place,
 * such as two apps on one's own computer. A client with neither a name nor
 * a redirect URI, or no longer registered, is only itself.
 */
export function agentKey(clientId: string, client: RegisteredClient | undefined): string {
  const softwareId = client?.softwareId?.trim();
  const name = client?.name ? plainName(client.name) : '';
  const places = [...new Set((client?.redirectUris ?? []).map(redirectPlace))].sort();
  if ((!softwareId && !name) || !places.length) return JSON.stringify(['client', clientId]);
  return JSON.stringify([softwareId ? `software:${softwareId}` : `name:${name}`, places]);
}

/**
 * Whether an agent's key names only places on the person's own devices, as
 * a native app's redirects are (RFC 8252 7.1, 7.3): loopback, or a scheme of
 * the app's own. Each install registers on its own and such registrations
 * all keep working side by side (D239); only a web address elsewhere
 * (http or https, not loopback) is an agent on the web.
 */
function localKey(key: string): boolean {
  const [kind, places] = JSON.parse(key) as [string, unknown];
  const web = (place: string) => place.startsWith('http://') || place.startsWith('https://');
  return (
    kind !== 'client' &&
    Array.isArray(places) &&
    places.every((p) => typeof p === 'string' && (p === 'loopback' || !web(p)))
  );
}

/** One registration of an agent: its consent, its id in the API and whether it was disconnected. */
export interface Registration {
  consent: AssistantConsent;
  clientId: string;
  credentialId: string;
  revokedAt: Date | null;
}

/** One agent of a person's: every registration of it, and the one it is listed as. */
export interface Agent {
  /** The same across the agent's registrations (D239). */
  agentId: string;
  /** The registration it is listed as: its newest one that was not disconnected, or else the one disconnected last. */
  listed: Registration;
  /** Every registration, newest first, the listed one among them. */
  registrations: Registration[];
  /** When the person first let the agent in, by any registration. */
  createdAt: Date;
  /**
   * Installed on the person's own devices (only loopback or app-scheme redirects): each
   * install's registration keeps working beside the others, and settings and
   * allowing it again apply to all of them (D239).
   */
  local: boolean;
}

/**
 * The registration an agent is listed as (`registrations` newest first): its
 * newest working one, or else the one disconnected last, since those it
 * replaced were disconnected before it; a consent's time is only to the
 * second, so registrations made in one second tie on it.
 */
function listedOf(registrations: Registration[]): Registration {
  const working = registrations.find((r) => !r.revokedAt);
  if (working) return working;
  return registrations.reduce((last, r) =>
    r.revokedAt!.getTime() > last.revokedAt!.getTime() ? r : last,
  );
}

/** A person's agents, newest first, each with all its registrations (D239). */
export async function agentsOf(
  auth: EmbassyAuth,
  storage: Storage,
  userId: Id<'user'>,
): Promise<Agent[]> {
  const [consents, cutoffs] = await Promise.all([
    auth.accounts.consents(userId),
    storage.as(userId).assistantCredentials.list(),
  ]);
  const clients = new Map(
    (await auth.accounts.clients([...new Set(consents.map((c) => c.clientId))])).map((c) => [
      c.clientId,
      c,
    ]),
  );
  const revoked = new Map(cutoffs.map((cutoff) => [cutoff.clientId, cutoff.revokedAt]));
  const groups = new Map<string, Registration[]>();
  // Consents come newest first, so each group's registrations do too.
  for (const consent of consents) {
    const key = agentKey(consent.clientId, clients.get(consent.clientId));
    const group = groups.get(key) ?? [];
    group.push({
      consent,
      clientId: consent.clientId,
      credentialId: await credentialId(consent.id),
      revokedAt: revoked.get(consent.clientId) ?? null,
    });
    groups.set(key, group);
  }
  const agents = await Promise.all(
    [...groups].map(async ([key, registrations]) => ({
      agentId: await stableUuid('agent', userId, key),
      listed: listedOf(registrations),
      registrations,
      createdAt: registrations.at(-1)!.consent.createdAt,
      local: localKey(key),
    })),
  );
  return agents.sort(
    (a, b) => b.listed.consent.createdAt.getTime() - a.listed.consent.createdAt.getTime(),
  );
}

/** The agent one of whose registrations has this id in the API, or the OAuth client. */
export function agentWith(
  agents: Agent[],
  match: { credentialId: string } | { clientId: string },
): Agent | undefined {
  return agents.find((agent) =>
    agent.registrations.some((r) =>
      'credentialId' in match
        ? r.credentialId === match.credentialId
        : r.clientId === match.clientId,
    ),
  );
}

/** The id of `userId`'s assistant `clientId`, for the page that allows it again. */
export async function credentialOf(
  auth: EmbassyAuth,
  userId: Id<'user'>,
  clientId: string,
): Promise<string> {
  const consent = (await auth.accounts.consents(userId)).find((c) => c.clientId === clientId);
  // A token outlives a consent only for an account being deleted.
  return consent ? credentialId(consent.id) : stableUuid('credential', userId, clientId);
}

/**
 * A person's agents, oldest first, each as the registration it is listed
 * as: the id the API knows it by and its OAuth client, with every client and
 * id it has had (D239).
 */
export async function assistantsOf(
  auth: EmbassyAuth,
  storage: Storage,
  userId: Id<'user'>,
): Promise<
  {
    credentialId: string;
    clientId: string;
    createdAt: Date;
    clientIds: string[];
    credentialIds: string[];
    /** The clients a change to its settings goes to: every registration of a local agent, else the listed one. */
    settingClientIds: string[];
  }[]
> {
  return (await agentsOf(auth, storage, userId)).reverse().map((agent) => ({
    credentialId: agent.listed.credentialId,
    clientId: agent.listed.clientId,
    createdAt: agent.createdAt,
    clientIds: agent.registrations.map((r) => r.clientId),
    credentialIds: agent.registrations.map((r) => r.credentialId),
    settingClientIds: agent.local
      ? agent.registrations.map((r) => r.clientId)
      : [agent.listed.clientId],
  }));
}

/**
 * A person allowed `clientId` on the consent page (D239). When an earlier
 * registration of the same agent still works, the new one gets that one's
 * settings on the person's own data and on what others share (Allowed, Ask
 * me or Blocked) and, unless the agent is local, takes its place: the
 * earlier registrations are disconnected as `DELETE /v1/credentials/{id}`
 * does, their keys with them (D203; the new registration gets keys of its
 * own when it signs in). A local agent's earlier registrations are other
 * installs, which keep working. When
 * none works any more but this is the new registration's first sign-in, it
 * still takes the settings of the newest one. A registration the person
 * disconnected that signs in again is left as it is (D125): allowing it
 * again is theirs to do.
 */
export async function replaceEarlier(
  auth: EmbassyAuth,
  storage: Storage,
  userId: Id<'user'>,
  clientId: string,
  first: boolean,
  now: Date = new Date(),
): Promise<void> {
  const agent = agentWith(await agentsOf(auth, storage, userId), { clientId });
  if (!agent) return;
  const self = agent.registrations.find((r) => r.clientId === clientId)!;
  if (self.revokedAt) return;
  const earlier = agent.registrations.filter((r) => r.clientId !== clientId);
  if (!earlier.length) return;
  const working = earlier.filter((r) => !r.revokedAt);
  const source = working[0] ?? (first ? earlier[0] : undefined);
  const mine = storage.as(userId);
  if (source) await copySettings(mine, source.clientId, clientId, now);
  if (agent.local) return;
  for (const old of working) {
    await mine.assistantCredentials.revoke(old.clientId, now);
    await storage.system.agentKeys.remove(userId, old.clientId);
  }
}

/** Gives `to` exactly `from`'s settings on the person's own data and on what others share (D187). */
async function copySettings(
  mine: ReturnType<Storage['as']>,
  from: string,
  to: string,
  now: Date,
): Promise<void> {
  const { permissions } = mine;
  const [ownFrom, ownTo, sharedFrom, sharedTo] = await Promise.all([
    permissions.ownAccess(from),
    permissions.ownAccess(to),
    permissions.sharedAccess(from),
    permissions.sharedAccess(to),
  ]);
  // What `to` has that `from` does not goes back to Allowed, the default.
  for (const row of ownTo)
    if (!ownFrom.some((o) => o.connectionId === row.connectionId && o.kind === row.kind))
      await permissions.setOwnAccess(to, row.connectionId, row.kind, 'allowed', now);
  for (const row of ownFrom)
    await permissions.setOwnAccess(to, row.connectionId, row.kind, row.state, now);
  for (const row of sharedTo)
    if (!sharedFrom.some((o) => o.ownerId === row.ownerId && o.kind === row.kind))
      await permissions.setSharedAccess(to, row.ownerId, row.kind, 'allowed', now);
  for (const row of sharedFrom)
    await permissions.setSharedAccess(to, row.ownerId, row.kind, row.state, now);
}
