/**
 * The admin's sign-in setup behind `/app/admin/sign-in` (D62): the OpenID
 * Connect provider, Google and Apple (D190), who may join with each, and
 * passwords; and which assistants may sign in (D132).
 */
import {
  appleProblem,
  ASSISTANT_HOST,
  AUTH_BASE_PATH,
  DEFAULT_OIDC_SCOPES,
  discoverOidc,
  OIDC_PROVIDER_ID,
  SOCIAL_LABELS,
  SOCIAL_PROVIDERS,
  type SocialProviderId,
} from '@embassys/auth';
import type { AdminResult, SignInSetup } from '@embassys/contracts';
import { adminError, adminForm } from '../../errors.ts';
import { userOf } from '../../principal.ts';
import type { RouteModule } from '../../services.ts';
import { validSetting } from '../../settings.ts';
import { saveSettings } from './shared.ts';

const CLIENT_ID = /^\S{1,255}$/;

/** The admin's sign-in setup: the provider, who may join with it, and passwords. */
export const signInAdminRoutes: RouteModule = (app, s) => {
  const { auth, value, publicUrl } = s;
  /** Whether the provider answered when this server was built. */
  const available = Boolean(s.oidc);
  const save = saveSettings.bind(null, s);
  const callback = (id: string) => `${publicUrl}${AUTH_BASE_PATH}/callback/${id}`;
  /** The providers that can sign someone in now, by Better Auth's ID. */
  const working = [
    ...(available ? [OIDC_PROVIDER_ID] : []),
    ...SOCIAL_PROVIDERS.filter((id) => s.social[id]),
  ];
  /** A name for the providers that work, for the admin's notices. */
  const named = (ids: readonly string[]) =>
    ids
      .map((id) =>
        id === OIDC_PROVIDER_ID ? (value.oidc?.label ?? id) : SOCIAL_LABELS[id as SocialProviderId],
      )
      .join(' or ');

  app.get('/v1/admin/sign-in', async (c) => {
    const user = userOf(c);
    const saved = value.oidc;
    return c.json({
      serverName: value.serverName,
      redirectUri: `${publicUrl}${AUTH_BASE_PATH}/callback/${OIDC_PROVIDER_ID}`,
      // The sign-in page as the server's links name it (D99).
      signInUrl: s.links.login(),
      defaultScopes: DEFAULT_OIDC_SCOPES,
      oidc: saved
        ? {
            issuer: saved.issuer,
            clientId: saved.clientId,
            label: saved.label,
            scopes: saved.scopes,
            signUp: saved.signUp,
          }
        : null,
      available,
      google: value.social.google
        ? {
            clientId: value.social.google.clientId,
            signUp: value.social.google.signUp,
            redirectUri: callback('google'),
            available: Boolean(s.social.google),
          }
        : null,
      apple: value.social.apple
        ? {
            clientId: value.social.apple.clientId,
            teamId: value.social.apple.teamId,
            keyId: value.social.apple.keyId,
            signUp: value.social.apple.signUp,
            redirectUri: callback('apple'),
            available: Boolean(s.social.apple),
          }
        : null,
      socialRedirectUris: { google: callback('google'), apple: callback('apple') },
      password: value.passwordSignIn,
      linked: await auth.accounts.hasOidcSignIn(user.userId),
      linkedWith: await auth.accounts.providerSignIns(user.userId, [
        OIDC_PROVIDER_ID,
        ...SOCIAL_PROVIDERS,
      ]),
    } satisfies SignInSetup);
  });

  // Reads the issuer's discovery document and keys, without saving anything.
  app.post('/v1/admin/sign-in/check', async (c) => {
    const form = await adminForm(c, 'issuer');
    const found = await discoverOidc(form.issuer, s.ports.fetch);
    if ('problem' in found) throw adminError(400, found.problem);
    return c.json({
      notice: `Found ${found.discovery.issuer}: it signs ID tokens with ${found.discovery.id_token_signing_alg_values_supported.join(', ')}.`,
    } satisfies AdminResult);
  });

  app.post('/v1/admin/sign-in', async (c) => {
    const form = await adminForm(
      c,
      'issuer',
      'clientId',
      'clientSecret',
      'label',
      'scopes',
      'signUp',
    );
    const found = await discoverOidc(form.issuer, s.ports.fetch);
    if ('problem' in found) throw adminError(400, found.problem);
    const issuer = found.discovery.issuer;
    const clientId = form.clientId;
    if (!CLIENT_ID.test(clientId)) throw adminError(400, 'Paste the client ID.');
    const saved = value.oidc;
    // Another provider or client: its subjects name other people.
    const moved = !saved || saved.issuer !== issuer || saved.clientId !== clientId;
    const clientSecret = form.clientSecret || (moved ? '' : saved.clientSecret);
    if (!clientSecret || clientSecret.length > 1024)
      throw adminError(400, 'Paste the client secret too.');
    const label = form.label;
    if (!validSetting('oidc.label', label))
      throw adminError(400, 'Name the button with up to 40 characters, such as your company.');
    const scopes = form.scopes.split(/\s+/).filter(Boolean);
    if (!validSetting('oidc.scopes', scopes))
      throw adminError(400, 'List the scopes separated by spaces, such as openid email profile.');
    const signUp = form.signUp === 'open' ? 'open' : 'invite';
    if (moved && saved) await auth.accounts.forgetOidcSignIns();
    return save(
      c,
      (current) => ({
        ...current,
        oidc: { issuer, clientId, clientSecret, label, scopes, signUp },
        // People sign in with the new provider for the first time; until an
        // admin has, passwords stay on.
        passwordSignIn: moved ? true : current.passwordSignIn,
      }),
      moved ? `Saved. Now sign in with ${label} yourself to check it.` : 'Sign-in settings saved.',
    );
  });

  app.post('/v1/admin/sign-in/delete', async (c) => {
    if (!value.oidc) return c.json({ notice: 'There is no provider.' } satisfies AdminResult);
    await auth.accounts.forgetOidcSignIns();
    // Passwords come back on unless Google or Apple still signs people in (D190).
    const others = Boolean(value.social.google || value.social.apple);
    return save(
      c,
      (current) => ({
        ...current,
        oidc: null,
        passwordSignIn: others ? current.passwordSignIn : true,
      }),
      `${value.oidc.label} removed.${others ? '' : ' People sign in with their passwords.'}`,
    );
  });

  // Sign-in with Google (D190): the admin's OAuth client at Google.
  app.post('/v1/admin/sign-in/google', async (c) => {
    const form = await adminForm(c, 'clientId', 'clientSecret', 'signUp');
    const saved = value.social.google;
    const clientId = form.clientId;
    if (!validSetting('social.google.clientId', clientId))
      throw adminError(400, 'Paste the client ID.');
    const clientSecret =
      form.clientSecret || (saved?.clientId === clientId ? saved.clientSecret : '');
    if (!clientSecret || clientSecret.length > 1024)
      throw adminError(400, 'Paste the client secret too.');
    const signUp = form.signUp === 'open' ? 'open' : 'invite';
    return save(
      c,
      (current) => ({
        ...current,
        social: { ...current.social, google: { clientId, clientSecret, signUp } },
      }),
      saved ? 'Google sign-in saved.' : 'Saved. Now sign in with Google yourself to check it.',
    );
  });

  // Sign in with Apple (D190): the Services ID, the team, and the key for it.
  app.post('/v1/admin/sign-in/apple', async (c) => {
    const form = await adminForm(c, 'clientId', 'teamId', 'keyId', 'privateKey', 'signUp');
    const saved = value.social.apple;
    const teamId = form.teamId.toUpperCase();
    const keyId = form.keyId.toUpperCase();
    // The key is kept when the admin leaves it empty and names the same key again.
    const privateKey =
      form.privateKey.trim() ||
      (saved && saved.teamId === teamId && saved.keyId === keyId ? saved.privateKey : '');
    // The deployment's apps (D250) are not on the page, and stay as they were.
    const apple = {
      clientId: form.clientId,
      teamId,
      keyId,
      privateKey,
      ...(saved?.appIds ? { appIds: saved.appIds } : {}),
    };
    const problem = await appleProblem(apple);
    if (problem) throw adminError(400, problem);
    const signUp = form.signUp === 'open' ? 'open' : 'invite';
    // Apple's subjects name people within one team: another team's are other people.
    if (saved && saved.teamId !== teamId) await auth.accounts.forgetSignIns('apple');
    return save(
      c,
      (current) => ({ ...current, social: { ...current.social, apple: { ...apple, signUp } } }),
      saved ? 'Sign in with Apple saved.' : 'Saved. Now sign in with Apple yourself to check it.',
    );
  });

  app.post('/v1/admin/sign-in/:provider{google|apple}/delete', async (c) => {
    const provider = c.req.param('provider') as SocialProviderId;
    const label = SOCIAL_LABELS[provider];
    if (!value.social[provider])
      return c.json({ notice: `${label} is not set up.` } satisfies AdminResult);
    // People keep their accounts; they sign in another way, which joins them again by address.
    await auth.accounts.forgetSignIns(provider);
    const left = { ...value.social, [provider]: null };
    const anyLeft = Boolean(value.oidc || left.google || left.apple);
    return save(
      c,
      (current) => ({
        ...current,
        social: { ...current.social, [provider]: null },
        passwordSignIn: anyLeft ? current.passwordSignIn : true,
      }),
      `${label} removed.${anyLeft ? '' : ' People sign in with their passwords.'}`,
    );
  });

  app.post('/v1/admin/sign-in/passwords/:change{on|off}', async (c) => {
    const user = userOf(c);
    if (c.req.param('change') === 'on')
      return save(
        c,
        (current) => ({ ...current, passwordSignIn: true }),
        'People can sign in with a password again.',
      );
    if (working.length === 0) throw adminError(409, 'Add a sign-in provider that works first.');
    // The admin turning passwords off must be able to get back in without one.
    const own = await auth.accounts.providerSignIns(user.userId, working);
    if (own.length === 0)
      throw adminError(
        409,
        `Sign in with ${named(working)} yourself first, so you can still get in.`,
      );
    return save(
      c,
      (current) => ({ ...current, passwordSignIn: false }),
      `Password sign-in is off. People sign in with ${named(working)}.`,
    );
  });

  // Which assistants may sign in (D132).
  app.post('/v1/admin/assistants/registration/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    return save(
      c,
      (current) => ({ ...current, assistants: { ...current.assistants, registration: on } }),
      on
        ? 'Assistants can now register themselves.'
        : 'Registration is off. Assistants sign in with their metadata document.',
    );
  });

  app.post('/v1/admin/assistants/trusted-only/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    if (on && value.assistants.trusted.length === 0)
      throw adminError(400, 'List the trusted assistants first.');
    return save(
      c,
      (current) => ({ ...current, assistants: { ...current.assistants, trustedOnly: on } }),
      on
        ? 'Only trusted assistants can sign in now.'
        : 'Any assistant with a metadata document can sign in again.',
    );
  });

  // Questions between agents (D259), off until the admin turns them on (D260).
  app.post('/v1/admin/agent-questions/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    return save(
      c,
      (current) => ({ ...current, agentQuestions: on }),
      on
        ? 'Agents can now ask other agents questions, which each person approves first.'
        : 'Questions between agents are off. No agent is offered them.',
    );
  });

  // Auto (D264): the server approves own agents' low-risk email and calendar calls, off until turned on.
  app.post('/v1/admin/auto-approval/:change{on|off}', async (c) => {
    const on = c.req.param('change') === 'on';
    return save(
      c,
      (current) => ({ ...current, autoApproval: on }),
      on
        ? 'People can now set their email and calendar tools to Auto.'
        : 'Auto is off. Email and calendar tools set to Auto ask each time.',
    );
  });

  app.post('/v1/admin/assistants/trusted', async (c) => {
    const form = await adminForm(c, 'hosts');
    const hosts = [
      ...new Set(
        form.hosts
          .split(/[\s,]+/)
          .map((host) =>
            host
              .toLowerCase()
              .replace(/^https?:\/\//, '')
              .replace(/\/+$/, ''),
          )
          .filter(Boolean),
      ),
    ];
    if (
      hosts.some((host) => !ASSISTANT_HOST.test(host)) ||
      !validSetting('assistants.trusted', hosts)
    )
      throw adminError(400, 'List up to 50 host names separated by commas, such as claude.ai.');
    if (hosts.length === 0 && value.assistants.trustedOnly)
      throw adminError(400, 'Turn off “only trusted assistants” before emptying the list.');
    return save(
      c,
      (current) => ({ ...current, assistants: { ...current.assistants, trusted: hosts } }),
      'Trusted assistants saved.',
    );
  });
};
