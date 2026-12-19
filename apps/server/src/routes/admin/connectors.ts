/**
 * The admin's setup guide for each connector whose plugin has one (D109):
 * the guide's steps, the screenshots of the provider's console, saving and
 * removing its settings, and checking them with the admin's own account. The
 * form is the guide's fields, checked by the connector's settings schema; a
 * `secret()` field is never sent back and is kept when left empty.
 */
import type { AdminResult, GuideData } from '@embassys/contracts';
import { AccessError, fromB64url, ownerGrant } from '@embassys/core';
import { adminError, adminForm } from '../../errors.ts';
import type { Id } from '@embassys/storage';
import { userOf } from '../../principal.ts';
import type { RouteModule, Services } from '../../services.ts';
import { guided, saveSettings, shownText } from './shared.ts';

/**
 * A short fingerprint of a picture's bytes for its address, so a release that
 * retakes a screenshot gives it a new address and browsers, which keep each
 * one for a day, fetch the new one.
 */
function fingerprint(data: string): string {
  let hash = 2166136261;
  for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

/** `Client ID` as it reads mid-sentence: `client ID`. */
const midSentence = (label: string) =>
  /^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label;

/** The setup guide for a connector, filled in for this server; null when it has none. */
async function guideData(
  s: Services,
  user: { id: Id<'user'>; email: string },
  id: string,
): Promise<GuideData | null> {
  const { value, publicUrl, connections, plugins } = s;
  const plugin = guided(s, id);
  if (!plugin) return null;
  const setup = plugin.setupGuide;
  const values: Record<string, string> = {
    serverName: value.serverName,
    adminEmail: user.email,
    redirectUri: `${publicUrl}/v1/connections/${id}/callback`,
    homePage: `${publicUrl}/`,
    privacyPolicy: value.privacyUrl ?? `${publicUrl}/privacy`,
    termsOfService: value.termsUrl ?? `${publicUrl}/terms`,
  };
  // `{project}` stays for the page, which fills in the project the admin types.
  const fill = (text: string) =>
    text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
  const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const random = Array.from(
    crypto.getRandomValues(new Uint8Array(6)),
    (n) => letters[n % letters.length],
  ).join('');
  const saved = value.connectors[id];
  const secrets = new Set(
    plugins
      .fields(id)
      .filter((f) => f.secret)
      .map((f) => f.name),
  );
  return {
    connector: { id, displayName: plugin.connector.displayName },
    intro: setup.intro.map(fill),
    afterwards: setup.afterwards.map(fill),
    project: setup.project
      ? {
          label: setup.project.label,
          pattern: setup.project.pattern,
          suggestion: setup.project.suggestion,
          value: saved?.project ?? setup.project.suggestion.replace('{random}', random),
          saved: Boolean(saved?.project),
        }
      : null,
    steps: setup.steps.map((step) => ({
      id: step.id,
      title: step.title,
      text: step.text.map(fill),
      link: step.link ? { label: step.link.label, url: fill(step.link.url) } : null,
      copy: (step.copy ?? [])
        .map((item) => ({ label: item.label, value: fill(item.value) }))
        .filter((item) => item.value),
      command: step.command ? fill(step.command) : null,
      picture: step.picture
        ? {
            url: `/setup-pictures/${encodeURIComponent(id)}/${encodeURIComponent(step.id)}?v=${fingerprint(step.picture.data)}`,
            width: step.picture.width,
            height: step.picture.height,
            alt: step.picture.alt,
          }
        : null,
      problems: (step.problems ?? []).map((problem) => ({
        message: problem.message,
        fix: fill(problem.fix),
      })),
    })),
    noun: setup.noun ?? 'settings',
    fields: setup.fields.map(({ name, label }) => {
      const secret = secrets.has(name);
      return { name, label, secret, value: secret ? null : shownText(saved?.settings[name]) };
    }),
    saved: Boolean(saved),
    connected: (await connections.list(user.id)).filter((row) => row.connector === id).length,
    check: Boolean(setup.check),
  };
}

export const connectorAdminRoutes: RouteModule = (app, s) => {
  const { registry, access, value, plugins } = s;
  const save = saveSettings.bind(null, s);

  app.get('/v1/admin/connectors/:connector', async (c) => {
    const user = userOf(c);
    const guide = await guideData(
      s,
      { id: user.userId, email: user.email },
      c.req.param('connector'),
    );
    if (!guide) throw adminError(404, 'There is no such setup.');
    return c.json(guide);
  });

  // Screenshots of the provider's console, from the connector package.
  app.get('/setup-pictures/:connector/:step', (c) => {
    const picture = guided(s, c.req.param('connector'))?.setupGuide.steps.find(
      (step) => step.id === c.req.param('step'),
    )?.picture;
    if (!picture) return c.notFound();
    return c.body(fromB64url(picture.data), 200, {
      'content-type': picture.type,
      'cache-control': 'public, max-age=86400',
      'x-content-type-options': 'nosniff',
    });
  });

  app.post('/v1/admin/connectors/:connector/check', async (c) => {
    const user = userOf(c);
    const id = c.req.param('connector');
    const plugin = guided(s, id);
    if (!plugin) throw adminError(404, 'There is no such setup.');
    const { setupGuide: setup, connector } = plugin;
    const check = setup.check;
    if (!check || !registry.get(id))
      throw adminError(400, `Save the ${setup.noun ?? 'settings'} first.`);
    try {
      // The admin's own account: the check runs on their data, as their own call.
      await access.run(ownerGrant(user), {
        actor: 'setup-check',
        capability: check.capability,
        input: check.input,
      });
    } catch (failure) {
      if (failure instanceof AccessError) {
        const diagnosis = setup.diagnose?.(failure);
        throw adminError(
          400,
          diagnosis?.message ??
            (failure.reason === 'not_connected'
              ? `Connect your own ${connector.displayName} account first.`
              : `${connector.displayName} did not answer (${failure.reason}). Connect again, then check again.`),
          diagnosis?.step,
        );
      }
      throw failure;
    }
    return c.json({
      notice: `${connector.displayName} works. People connect their accounts under Connections in the app.`,
    } satisfies AdminResult);
  });

  // The guide's fields over what is saved, a secret left empty kept, checked
  // by the connector's own schema; the first problem names its field.
  app.post('/v1/admin/connectors/:connector', async (c) => {
    const id = c.req.param('connector');
    const plugin = guided(s, id);
    if (!plugin) throw adminError(404, 'There is no such setup.');
    const setup = plugin.setupGuide;
    const fields = setup.fields;
    const form = await adminForm(c, 'project', ...fields.map((field) => field.name));
    const secrets = new Set(
      plugins
        .fields(id)
        .filter((f) => f.secret)
        .map((f) => f.name),
    );
    const current = value.connectors[id]?.settings ?? {};
    const next: Record<string, unknown> = { ...current };
    for (const { name } of fields) {
      const given = form[name];
      if (given) next[name] = given;
      else if (!secrets.has(name)) delete next[name];
    }
    const checked = plugin.connector.settings.safeParse(next);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const field = fields.find((f) => f.name === issue?.path[0]);
      if (field && next[field.name] === undefined)
        throw adminError(400, `Paste the ${midSentence(field.label)} too.`, field.step);
      throw adminError(
        400,
        field
          ? `The ${midSentence(field.label)} ${issue?.message ?? 'is not valid'}.`
          : (issue?.message ?? 'Check the form and try again.'),
        field?.step,
      );
    }
    const pattern = setup.project ? new RegExp(`^(?:${setup.project.pattern})$`) : null;
    const typed = form.project ?? '';
    const project = pattern?.test(typed) ? typed : null;
    const noun = setup.noun ?? 'settings';
    return save(
      c,
      (settings) => ({
        ...settings,
        connectors: {
          ...settings.connectors,
          [id]: { settings: checked.data as Record<string, unknown>, project },
        },
      }),
      `${noun[0]!.toUpperCase()}${noun.slice(1)} saved. Now connect your own account to check it.`,
    );
  });

  app.post('/v1/admin/connectors/:connector/delete', async (c) => {
    const id = c.req.param('connector');
    const plugin = guided(s, id);
    if (!plugin) throw adminError(404, 'There is no such setup.');
    return save(
      c,
      (settings) => ({
        ...settings,
        connectors: Object.fromEntries(
          Object.entries(settings.connectors).filter(([other]) => other !== id),
        ),
      }),
      `${plugin.connector.displayName} ${plugin.setupGuide.noun ?? 'settings'} removed.`,
    );
  });
};
