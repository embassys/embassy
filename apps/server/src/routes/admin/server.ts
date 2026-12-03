/**
 * The admin's server settings (D40): what the admin pages load, the server's
 * name and address, its contact and legal pages, which services it offers
 * (D43), how long held writes wait (D57) and the limits (D136).
 */
import type { Federation } from '@embassys/central';
import type { AdminData, AdminResult, AdminUpdates } from '@embassys/contracts';
import type { UpdateLink } from '../../update-link.ts';
import { SOFTWARE_VERSION } from '../../version.ts';
import { askCentral, listing } from '../../directory.ts';
import { adminError, adminForm, firstIssue } from '../../errors.ts';
import { userOf } from '../../principal.ts';
import type { RouteModule, Services } from '../../services.ts';
import { DEFAULT_LIMITS, LIMIT_NAMES, MAX_LIMIT } from '../../default-limiter.ts';
import {
  CUSTOM_CONNECTORS,
  publicUrl as publicUrlSchema,
  validSetting,
  type CustomConnectors,
} from '../../settings.ts';
import { expiresOf, guided, saveSettings, savedOf, servicesOf } from './shared.ts';

/** What the admin page says once the custom connectors switch is saved (D208). */
const CUSTOM_CONNECTORS_SAVED: Record<CustomConnectors, string> = {
  off: 'Custom connectors are off. Only the built-in connectors can be used.',
  approved: 'Only approved custom connectors can be used. Nobody can sign up to build one.',
  on: 'Custom connectors are on. Anyone can build one and use it themselves.',
};

const isCustomConnectors = (value: string): value is CustomConnectors =>
  (CUSTOM_CONNECTORS as readonly string[]).includes(value);

/** Compares versions like `1.2.3`; negative when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

/** This server's version against central's latest and minimum (D147). */
async function updates(
  federation: Federation | null,
  update: UpdateLink | undefined,
): Promise<AdminUpdates> {
  const running = SOFTWARE_VERSION;
  let latest: string | null = null;
  let minimum: string | null = null;
  try {
    if (federation) ({ latest, minimum } = await federation.central.versions());
  } catch {
    // Central didn't answer: nothing to say about updates.
  }
  const action = update ? { url: update.url, steps: update.steps } : null;
  return { running, latest, minimum, state: updateState(running, latest, minimum), action };
}

/** Whether a server running `running` must update, may, or is current (D147). */
export function updateState(
  running: string,
  latest: string | null,
  minimum: string | null,
): AdminUpdates['state'] {
  if (minimum && compareVersions(running, minimum) < 0) return 'required';
  if (latest && compareVersions(running, latest) < 0) return 'available';
  return latest ? 'current' : 'unknown';
}

/** What the admin pages show. */
async function adminData(s: Services, me: string): Promise<AdminData> {
  const { value, mail, auth, storage, publicUrl, keyring, federation } = s;
  const from = value.mail?.settings.from;
  const people = await auth.accounts.list();
  return {
    me,
    serverName: value.serverName,
    publicUrl,
    people: people.map(({ id, name, email, role, approval, twoStep }) => ({
      id,
      name,
      email,
      role,
      approval: approval ?? null,
      twoStep,
    })),
    invites: (await storage.system.invites.list(new Date())).map((invite) => ({
      id: invite.id,
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt.toISOString(),
    })),
    connectors: s.plugins.list.flatMap(({ connector }) => {
      const plugin = guided(s, connector.id);
      return plugin
        ? [
            {
              id: connector.id,
              displayName: connector.displayName,
              noun: plugin.setupGuide.noun ?? 'settings',
              saved: savedOf(s, connector.id),
              brokered: Boolean(s.registry.get(connector.id)?.brokered),
              services: servicesOf(s, connector),
              expires: expiresOf(s, connector.id),
            },
          ]
        : [];
    }),
    signIn: {
      oidc: value.oidc
        ? { label: value.oidc.label, issuer: value.oidc.issuer, signUp: value.oidc.signUp }
        : null,
      available: Boolean(s.oidc),
      google: value.social.google
        ? { signUp: value.social.google.signUp, available: Boolean(s.social.google) }
        : null,
      apple: value.social.apple
        ? { signUp: value.social.apple.signUp, available: Boolean(s.social.apple) }
        : null,
      password: value.passwordSignIn,
      assistants: value.assistants,
    },
    mailVia: mail?.via ?? null,
    mailFrom: mail && mail.via !== 'central' && typeof from === 'string' ? from : null,
    federation: value.federation?.name ?? null,
    centralName: s.clients.central?.name ?? null,
    portalUrl: s.clients.central ? `${s.clients.central.url}/portal` : null,
    federationKey: Boolean(value.federation?.apiKey),
    federationSettings: value.federation
      ? {
          acceptsExternal: value.federation.acceptsExternal,
          signupApproval: value.federation.signupApproval,
        }
      : null,
    listed: await listing(federation, value.federation, publicUrl),
    updates: await updates(federation, s.options.update),
    contact: value.contact,
    contactFallback: people.find((person) => person.role === 'admin')?.email ?? null,
    privacyUrl: value.privacyUrl,
    termsUrl: value.termsUrl,
    signInLinks: value.signInLinks,
    emailCodes: value.emailCodes,
    emailSignUp: value.emailSignUp,
    writeReviewMinutes: value.writeReviewMinutes,
    customConnectors: value.customConnectors,
    agentQuestions: value.agentQuestions,
    autoApproval: value.autoApproval,
    limits: {
      values: { ...value.limits },
      defaults: { ...DEFAULT_LIMITS },
      ownLimiter: Boolean(s.ports.shouldThrottle),
    },
    rotation: keyring.rotation,
  };
}

export const serverAdminRoutes: RouteModule = (app, s) => {
  const { value, publicUrl, registry } = s;
  const save = saveSettings.bind(null, s);

  app.get('/v1/admin', async (c) => c.json(await adminData(s, userOf(c).userId)));

  app.post('/v1/admin/server', async (c) => {
    const form = await adminForm(c, 'serverName', 'publicUrl', 'contact', 'privacyUrl', 'termsUrl');
    const name = form.serverName;
    const url = publicUrlSchema.safeParse(form.publicUrl);
    if (!validSetting('serverName', name))
      throw adminError(400, 'Give the server a name of up to 80 characters.');
    if (!url.success) throw adminError(400, `The address ${firstIssue(url.error)}.`);
    const contact = form.contact.toLowerCase();
    if (contact && !validSetting('contact', contact))
      throw adminError(400, 'Enter a valid contact email address.');
    const links: Record<'privacyUrl' | 'termsUrl', string | null> = {
      privacyUrl: null,
      termsUrl: null,
    };
    for (const key of ['privacyUrl', 'termsUrl'] as const) {
      const link = form[key];
      if (!link) continue;
      if (!validSetting(key, link))
        throw adminError(
          400,
          `Your own ${key === 'privacyUrl' ? 'privacy policy' : 'terms'} need an https:// address.`,
        );
      links[key] = link;
    }
    const moved = url.data === publicUrl ? null : url.data;
    const saved = await save(
      c,
      (current) => ({
        ...current,
        serverName: name,
        publicUrl: url.data,
        contact: contact || null,
        ...links,
      }),
      'Server settings saved.',
      moved ?? undefined,
    );
    if (!moved || !value.federation?.apiKey || !s.clients.central) return saved;
    // Central re-reads the handshake at the new address (`sync`), so the directory follows the move.
    const client = await s.federationFor(value.federation, moved);
    const listed = await askCentral(
      s.log,
      () => client.central.sync(),
      value.federation.name,
      moved,
      s.clients.central.name,
    );
    if (typeof listed !== 'string') return saved;
    return c.json({
      notice: `Server settings saved. ${listed} Press Register under Federation once the new address works.`,
      address: moved,
    } satisfies AdminResult);
  });

  // The admin chooses which services the server offers (D43), a switch for a
  // broken integration too. The list is in the settings row, which every request
  // reads, so a change applies from the next one.
  app.post('/v1/admin/services/:slug/:change{on|off}', async (c) => {
    const slug = c.req.param('slug');
    const service = registry
      .definitions()
      .flatMap((definition) => servicesOf(s, definition))
      .find((one) => one.slug === slug);
    if (!service) throw adminError(404, `No service ${slug} on this server.`);
    const on = c.req.param('change') === 'on';
    return save(
      c,
      (current) => ({
        ...current,
        servicesOff: on
          ? current.servicesOff.filter((one) => one !== slug)
          : [...new Set([...current.servicesOff, slug])],
      }),
      on
        ? `${service.name} is on. People can connect it and use it again.`
        : `${service.name} is off. Nothing is read or sent through it, and nobody can connect it.`,
    );
  });

  app.post('/v1/admin/write-review', async (c) => {
    const form = await adminForm(c, 'minutes');
    const minutes = Number(form.minutes);
    if (!validSetting('writeReviewMinutes', minutes))
      throw adminError(400, 'Choose between 10 minutes and 7 days.');
    return save(
      c,
      (current) => ({ ...current, writeReviewMinutes: minutes }),
      'Held writes now wait that long for a confirmation.',
    );
  });

  // Custom connectors (D208): off until the admin chooses.
  app.post('/v1/admin/custom-connectors', async (c) => {
    const form = await adminForm(c, 'mode');
    const mode = form.mode;
    if (!isCustomConnectors(mode)) throw adminError(400, 'Choose off, approved only or on.');
    return save(
      c,
      (current) => ({ ...current, customConnectors: mode }),
      CUSTOM_CONNECTORS_SAVED[mode],
    );
  });

  // The default limiter's numbers and the notification caps (D136); each
  // build of the server counts with the row's.
  app.post('/v1/admin/limits', async (c) => {
    const form = await adminForm(c, ...LIMIT_NAMES);
    const limits = { ...value.limits };
    for (const name of LIMIT_NAMES) {
      const given = form[name].trim();
      const number = /^\d+$/.test(given) ? Number(given) : NaN;
      if (!validSetting(`limits.${name}`, number))
        throw adminError(400, `Each limit is a whole number from 0 to ${MAX_LIMIT}.`);
      limits[name] = number;
    }
    return save(c, (current) => ({ ...current, limits }), 'Limits saved.');
  });
};
