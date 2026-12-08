/**
 * HTTP routes for the developer portal (D208, D212, D221, D224, D232, D233).
 * Validation, compilation, and persistence live in `../developers.ts`.
 */
import { apiToJson } from '@embassys/connector-manifest';
import { callbackPath } from '@embassys/core';
import { ApiError } from '../api.ts';
import { productViews } from '../connections-api.ts';
import {
  MAX_CONNECTORS_PER_DEVELOPER,
  MAX_VERSION_CHARS,
  MAX_VERSIONS,
  type CustomEntry,
  type StoredVersion,
} from '../custom-connectors.ts';
import { developerGuide } from '../developer-guide.ts';
import {
  builtInNames,
  change,
  checkForm,
  commitVersion,
  compileFile,
  detail,
  fileBody,
  formBody,
  later,
  limited,
  listed,
  nameRefused,
  namespaceOf,
  publishes,
  PUBLISHES_PER_HOUR,
  rebuild,
  RESERVED_NAMESPACES,
  slugOf,
  usernameOf,
} from '../developers.ts';
import { parseBody } from '../errors.ts';
import { render } from '../pages.ts';
import { userOf } from '../principal.ts';
import { removeAccount } from '../remove-account.ts';
import type { RouteModule } from '../services.ts';

export { publishes, PUBLISHES_PER_HOUR, RESERVED_NAMESPACES };

export const developerRoutes: RouteModule = (app, s) => {
  // The open guide to writing a connector, for anyone to read (D221).
  app.get('/developers/guide', (c) => render(c, developerGuide(s.brand, s.publicUrl)));

  // Only while the switch is On does anyone build connectors (D208).
  app.use('/v1/dev/*', async (_c, next) => {
    if (s.value.customConnectors !== 'on')
      throw new ApiError(
        404,
        'custom_connectors_off',
        'This server’s admin has not turned custom connectors on.',
      );
    await next();
  });

  // The connectors the person signed in defined, latest first (D233): nobody
  // lists or reads anyone else's.
  app.get('/v1/dev/connectors', async (c) => {
    const user = userOf(c);
    const { index } = await s.customStore.read();
    const mine = Object.values(index.connectors).filter((entry) => entry.ownerId === user.userId);
    const views = await productViews(s, user.userId);
    const all = await Promise.all(mine.map((entry) => listed(s, entry, user.userId, views)));
    return c.json(all.sort((a, b) => b.updated_at.localeCompare(a.updated_at)));
  });

  // Someone else's connector is not found, as one that does not exist.
  app.get('/v1/dev/connectors/:id', async (c) => {
    const user = userOf(c);
    const entry = (await s.customStore.read()).index.connectors[c.req.param('id')];
    if (!entry || entry.ownerId !== user.userId) throw new ApiError(404, 'not_found');
    return c.json(await detail(s, entry, user.userId));
  });

  // Deletes a connector of yours (D236): each of your accounts of it is
  // removed as Remove removes one, ending what used it, then the connector
  // itself, so its name is free again. Someone else's is not found.
  app.delete('/v1/dev/connectors/:id', async (c) => {
    const user = userOf(c);
    const id = c.req.param('id');
    const entry = (await s.customStore.read()).index.connectors[id];
    if (!entry || entry.ownerId !== user.userId) throw new ApiError(404, 'not_found');
    let removed = 0;
    for (const view of await productViews(s, user.userId))
      if (view.connection.connector === id && (await removeAccount(s, user.userId, view)))
        removed++;
    await change(s, (current) => {
      if (current.connectors[id]?.ownerId !== user.userId) throw new ApiError(404, 'not_found');
      delete current.connectors[id];
    });
    await rebuild(s);
    return c.json({ deleted: true, accounts_removed: removed });
  });

  // The form checked as saving checks it, short of the sign-in; nothing is stored.
  app.post('/v1/dev/form/check', async (c) => {
    const user = userOf(c);
    await limited(s, user.userId);
    const checked = await checkForm(s, user.userId, await parseBody(c, formBody));
    return c.json({
      id: checked.id,
      version: checked.version,
      redirect_uri: `${s.publicUrl}${callbackPath(checked.id)}`,
      tools: checked.compiled.capabilities.map((t) => ({
        action: t.id,
        title: t.title,
        effect: t.effect,
      })),
    });
  });

  // Saves the form (D232): checked as `form/check` checks it, then kept as the
  // connector's live version at once. Its owner connects an account the way
  // any connector is connected, and that sign-in is what tries it.
  app.post('/v1/dev/form/save', async (c) => {
    const user = userOf(c);
    await limited(s, user.userId);
    const checked = await checkForm(s, user.userId, await parseBody(c, formBody));
    const hash = await s.customStore.putVersion(checked.id, checked.stored);
    await commitVersion(s, {
      ownerId: user.userId,
      id: checked.id,
      hash,
      version: checked.version,
      title: checked.compiled.displayName,
      client: checked.client ? await s.customStore.sealClient(checked.id, checked.client) : null,
      created: checked.entry === null,
    });
    return c.json({ id: checked.id, version: checked.version });
  });

  // A whole connector file checked, storing nothing: what publishing would refuse, or what it would publish.
  app.post('/v1/dev/check', async (c) => {
    await limited(s, userOf(c).userId);
    const body = await parseBody(c, fileBody);
    const { compiled } = await compileFile(s, body);
    return c.json({
      id: compiled.id,
      title: compiled.displayName,
      version: compiled.version,
      tools: compiled.capabilities.map((t) => ({ action: t.id, title: t.title, effect: t.effect })),
    });
  });

  // Publishes an API key connector's file under your username; an OAuth one is saved from the form, which keeps its client.
  app.post('/v1/dev/connectors', async (c) => {
    const user = userOf(c);
    await limited(s, user.userId);
    const body = await parseBody(c, fileBody);
    const { file, compiled, apis } = await compileFile(s, body);
    if (file.auth.type === 'oauth2')
      throw new ApiError(
        422,
        'sign_in_untested',
        'An OAuth connector is saved from the portal’s form, which keeps its client.',
      );
    const username = await usernameOf(s, user.userId);
    if (namespaceOf(file.name) !== username)
      throw new ApiError(
        403,
        'namespace_not_yours',
        `Name it @${username}/<name>: after your username.`,
      );
    const own = file.name.slice(file.name.indexOf('/') + 1);
    const why = nameRefused(own, builtInNames(s));
    if (why) throw new ApiError(422, 'name_reserved', why);
    const stored: StoredVersion = {
      file: body.file,
      apis: Object.fromEntries(Object.entries(apis).map(([name, api]) => [name, apiToJson(api)])),
    };
    if (JSON.stringify(stored).length > MAX_VERSION_CHARS)
      throw new ApiError(
        422,
        'version_too_large',
        'The file and the operations it keeps are too large to store.',
      );
    const hash = await s.customStore.putVersion(file.name, stored);
    const now = new Date().toISOString();
    const entry = await change(s, (current) => {
      const all = Object.values(current.connectors);
      const before = current.connectors[file.name];
      if (before && before.ownerId !== user.userId)
        throw new ApiError(403, 'namespace_taken', `${file.name} belongs to another developer.`);
      const clash = all.find((e) => e.id !== file.name && slugOf(e.id) === slugOf(file.name));
      if (clash)
        throw new ApiError(
          409,
          'name_taken',
          `${file.name} reads the same as ${clash.id}; choose another name.`,
        );
      if (
        !before &&
        all.filter((e) => e.ownerId === user.userId).length >= MAX_CONNECTORS_PER_DEVELOPER
      )
        throw new ApiError(
          409,
          'too_many_connectors',
          `A developer holds at most ${MAX_CONNECTORS_PER_DEVELOPER} connectors.`,
        );
      const latest = before?.versions.at(-1)?.version;
      if (latest && !later(file.version, latest))
        throw new ApiError(409, 'version_not_later', `Publish a version after ${latest}.`);
      if ((before?.versions.length ?? 0) >= MAX_VERSIONS)
        throw new ApiError(
          409,
          'too_many_versions',
          `A connector keeps at most ${MAX_VERSIONS} versions.`,
        );
      const next: CustomEntry = before ?? {
        id: file.name,
        ownerId: user.userId,
        title: compiled.displayName,
        tier: 'private',
        live: null,
        versions: [],
        suspended: null,
        testers: [],
        client: null,
        createdAt: now,
        updatedAt: now,
      };
      next.title = compiled.displayName;
      next.updatedAt = now;
      next.versions.push({
        version: file.version,
        hash,
        publishedAt: now,
        review: 'none',
        notes: null,
      });
      next.live = file.version;
      current.connectors[file.name] = next;
      return next;
    });
    await rebuild(s);
    return c.json({ id: entry.id, version: file.version, live: entry.live, hash }, 201);
  });
};
