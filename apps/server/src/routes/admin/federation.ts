/**
 * Joining the federation from the admin page: registering with central
 * (`POST /v1/tenants`) with an API key of the owner's central account, which
 * the admin either pastes from central's portal (D49) or gets by pressing
 * Connect, signing in to central and pressing Allow there (D165);
 * registering again re-reads this server (`sync`).
 * Central is named as the deployment names it (D112); a server whose
 * deployment names none cannot join. Once joined, the admin chooses Public or
 * Private and whether new people wait for approval, here only (D162). And the notices of changes central made
 * to the settings (D149), which the admin's Home shows until dismissed (D161).
 */
import { CentralError, connectUrl, exchangeConnectCode, pkce } from '@embassys/central';
import type { AdminResult } from '@embassys/contracts';
import { SEALED, SealedValueError } from '@embassys/core';
import * as z from 'zod';
import { askCentral, listedNotice, register } from '../../directory.ts';
import { adminError, adminForm } from '../../errors.ts';
import { messageOf } from '../../log.ts';
import { settingsChangedText } from '../../notifications.ts';
import { userOf } from '../../principal.ts';
import { parseId } from '@embassys/storage';
import type { RouteModule } from '../../services.ts';
import { newFederation, SettingsConflict, validSetting } from '../../settings.ts';
import { saveSettings } from './shared.ts';

/** How long the admin has to sign in to central and press Allow. */
const CONNECT_MS = 15 * 60 * 1000;

/** What the `state` sent to central carries, sealed: only this server opens it. */
const pendingConnect = z.object({
  name: z.string(),
  verifier: z.string(),
  /** The admin who pressed Connect, who alone may finish it. */
  userId: z.string(),
  until: z.number(),
});

/** What the admin page says when central's Allow didn't come back. */
function connectRefusal(reason: string, name: string, central: string): string {
  if (reason === 'access_denied') return `Not connected: you cancelled on ${central}.`;
  if (reason === 'name_taken')
    return `Another ${central} account already has ${name}. Choose another name, or sign in to ${central} with the account that has it.`;
  if (reason === 'name_too_short' || reason === 'name_reserved' || reason === 'name_invalid')
    return `${central} doesn’t allow ${name} as a name. Choose another.`;
  if (reason === 'address_taken')
    return `Another server on ${central} already has this server’s address.`;
  if (reason === 'too_many_servers')
    return `Your ${central} account has reached its limit of servers.`;
  if (reason === 'tenant_suspended') return `${central} has suspended ${name}.`;
  if (reason === 'code_expired') return `That took too long. Press Connect to ${central} again.`;
  return `${central} didn’t connect this server (${reason}). Press Connect to ${central} again.`;
}

export const federationAdminRoutes: RouteModule = (app, s) => {
  const { value, settings, loaded } = s;

  const central = () => {
    const named = s.clients.central;
    if (!named) throw adminError(400, 'This server has no central to join.');
    return named;
  };

  /** Saves `name` with `apiKey` (a new signing key for a new name) and registers it. */
  const join = async (name: string, apiKey: string): Promise<AdminResult> => {
    const centralName = central().name;
    const same = value.federation && name === value.federation.name ? value.federation : null;
    const made = same ?? (await newFederation(name));
    if (typeof made === 'string') throw adminError(400, made);
    const entry = { ...made, apiKey };
    try {
      // Saved first: central reads this server's handshake while it registers it.
      await settings.update(loaded, (current) => ({ ...current, federation: entry }));
    } catch (failure) {
      if (failure instanceof SettingsConflict) throw adminError(409, failure.message);
      throw failure;
    }
    const client = await s.federationFor(entry);
    const result = await askCentral(
      s.log,
      () => register(client, value.contact),
      entry.name,
      s.publicUrl,
      centralName,
    );
    if (typeof result === 'string') throw adminError(409, result);
    return { notice: listedNotice(entry.name, result.status, centralName) };
  };

  app.post('/v1/admin/federation', async (c) => {
    const form = await adminForm(c, 'name', 'apiKey');
    const { name: centralName } = central();
    const name = form.name.toLowerCase();
    const same = value.federation && name === value.federation.name ? value.federation : null;
    const apiKey = form.apiKey || same?.apiKey || '';
    if (!apiKey) throw adminError(400, `Paste the API key from the ${centralName} portal.`);
    if (!validSetting('federation.apiKey', apiKey))
      throw adminError(
        400,
        `That doesn’t look like ${/^[aeiou]/i.test(centralName) ? 'an' : 'a'} ${centralName} API key.`,
      );
    return c.json((await join(name, apiKey)) satisfies AdminResult);
  });

  const connects = s.keyring.vault.box(SEALED.centralConnect, pendingConnect);
  /** Where central sends the admin back: this server's admin page, on its own address. */
  const returnTo = () => `${s.links.admin()}/server`;

  // Connect (D165): off to central's portal to sign in and press Allow.
  app.post('/v1/admin/federation/connect', async (c) => {
    const form = await adminForm(c, 'name');
    const { url: centralUrl, name: centralName } = central();
    const made = await newFederation(form.name);
    if (typeof made === 'string') throw adminError(400, made);
    if (new URL(returnTo()).origin !== new URL(s.publicUrl).origin)
      throw adminError(
        400,
        `This server’s admin page isn’t on its own address, so ${centralName} can’t send you back. Paste an API key instead.`,
      );
    const { verifier, challenge } = await pkce();
    const state = await connects.seal(
      { name: made.name, verifier, userId: userOf(c).userId, until: Date.now() + CONNECT_MS },
      undefined,
    );
    return c.json({
      go: connectUrl(centralUrl, {
        name: made.name,
        address: s.publicUrl,
        redirectUri: returnTo(),
        state,
        challenge,
      }),
    } satisfies AdminResult);
  });

  // Back from central: its code, traded once with the verifier only this server holds.
  app.post('/v1/admin/federation/connect/finish', async (c) => {
    const form = await adminForm(c, 'state', 'code', 'error');
    const { url: centralUrl, name: centralName } = central();
    let pending: z.infer<typeof pendingConnect>;
    try {
      pending = await connects.open(form.state, undefined);
    } catch (failure) {
      if (failure instanceof SealedValueError)
        throw adminError(
          400,
          `That link isn’t this server’s. Press Connect to ${centralName} again.`,
        );
      throw failure;
    }
    if (pending.userId !== userOf(c).userId)
      throw adminError(
        409,
        `Another admin started this. Press Connect to ${centralName} yourself.`,
      );
    if (pending.until < Date.now())
      throw adminError(400, connectRefusal('code_expired', pending.name, centralName));
    if (form.error || !form.code) {
      // Central's reason, as a code only: it is shown in the admin's words.
      const reason = /^[a-z_]{1,60}$/.test(form.error) ? form.error : 'no_code';
      throw adminError(409, connectRefusal(reason, pending.name, centralName));
    }
    let connected;
    try {
      connected = await exchangeConnectCode(
        centralUrl,
        { code: form.code, verifier: pending.verifier },
        s.ports.fetch,
      );
    } catch (failure) {
      if (!(failure instanceof CentralError) || failure.status >= 500) {
        s.log.error('central.unreachable', { message: messageOf(failure) });
        throw adminError(
          409,
          `${centralName} could not be reached. Press Connect to ${centralName} again.`,
        );
      }
      throw adminError(409, connectRefusal(failure.reason, pending.name, centralName));
    }
    if (connected.name !== pending.name || connected.publicUrl !== s.publicUrl)
      throw adminError(409, connectRefusal('answer_mismatch', pending.name, centralName));
    if (!validSetting('federation.apiKey', connected.apiKey))
      throw adminError(409, connectRefusal('answer_invalid', pending.name, centralName));
    return c.json((await join(connected.name, connected.apiKey)) satisfies AdminResult);
  });

  // Public or Private, and whether new people wait for an admin, set here only (D162).
  const choose = async (
    change: { acceptsExternal: boolean } | { signupApproval: 'auto' | 'manual' },
    notice: string,
  ) => {
    const entry = value.federation;
    if (!entry) throw adminError(409, 'Register this server first.');
    const next = { ...entry, ...change };
    try {
      await settings.update(loaded, (current) => ({ ...current, federation: next }));
    } catch (failure) {
      if (failure instanceof SettingsConflict) throw adminError(409, failure.message);
      throw failure;
    }
    const central = s.clients.central?.name;
    if (next.acceptsExternal === entry.acceptsExternal || !central)
      return { notice } satisfies AdminResult;
    // Central re-reads the handshake, which states Public or Private, so the directory follows.
    const client = await s.federationFor(next);
    const listed = await askCentral(
      s.log,
      () => client.central.sync(),
      entry.name,
      s.publicUrl,
      central,
    );
    return {
      notice:
        typeof listed === 'string'
          ? `${notice} ${listed} Press Register to tell ${central}.`
          : notice,
    } satisfies AdminResult;
  };

  app.post('/v1/admin/federation/public/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    return c.json(
      await choose(
        { acceptsExternal: on },
        on
          ? 'People on other servers can send requests to people here.'
          : 'Only people on this server can send requests here.',
      ),
    );
  });

  app.post('/v1/admin/federation/approval/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    return c.json(
      await choose(
        { signupApproval: on ? 'manual' : 'auto' },
        on
          ? 'New people wait until an admin approves them.'
          : 'New people join at once. Anyone already waiting still needs approving.',
      ),
    );
  });

  app.post('/v1/admin/federation/delete', async (c) =>
    saveSettings(
      s,
      c,
      (current) => ({ ...current, federation: null }),
      'This server left the federation.',
    ),
  );

  // Other servers whose key is not the one first seen (D205): calls to and
  // from them stop until the admin trusts the new key.
  app.get('/v1/admin/federation/keys', async (c) => {
    const changed = new Map<string, Date>();
    for (const key of await s.storage.system.peerKeys.changed()) {
      const seen = changed.get(key.server);
      if (!seen || key.seenAt > seen) changed.set(key.server, key.seenAt);
    }
    return c.json({
      changed: [...changed].map(([server, seenAt]) => ({ server, seen_at: seenAt.toISOString() })),
    });
  });

  app.post('/v1/admin/federation/keys/:server/trust', async (c) => {
    const server = c.req.param('server');
    if (!(await s.storage.system.peerKeys.trust(server)))
      throw adminError(404, `${server}'s key has not changed.`);
    return c.json({ notice: `${server}'s new key is trusted.` } satisfies AdminResult);
  });

  app.get('/v1/admin/notices', async (c) => {
    const notes = await s.notifier.settingsNotices(userOf(c).userId);
    return c.json({
      notices: notes.map((note) => ({
        id: note.id,
        text: `${settingsChangedText(note.payload)}.`,
        created_at: note.createdAt.toISOString(),
      })),
    });
  });

  app.post('/v1/admin/notices/:id/dismiss', async (c) => {
    const id = parseId('notification', c.req.param('id'));
    if (!id || !(await s.notifier.dismissSettingsNotice(userOf(c).userId, id)))
      throw adminError(404, 'That notice is gone.');
    return c.json({ notice: 'Dismissed.' } satisfies AdminResult);
  });
};
