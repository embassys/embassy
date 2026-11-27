/**
 * The two links a guest's request email carries that work without signing
 * in (D129): `/requests/:id/decline?t=…` declines that request as its owner
 * would, and `/unsubscribe?t=…` stops requests to the address, from the
 * person who asked or from anyone. Each opens a page that asks first; only
 * its form's POST changes anything, so a mail scanner that opens links
 * changes nothing. A mail client's one-click unsubscribe (RFC 8058) posts
 * `List-Unsubscribe=One-Click` and stops every request.
 */
import { escape, layout, messagePage, render } from '../pages.ts';
import type { RouteModule, Services } from '../services.ts';
import type { Context } from 'hono';

/** The link's token, from its query. */
function tokenOf(c: Context): string {
  const token = c.req.query('t') ?? '';
  return token.length <= 2048 ? token : '';
}

function invalid(c: Context, s: Services) {
  return render(
    c,
    messagePage(
      'This link does not work',
      'It was not made by this server, or it was cut short. Open the link from the email again.',
      s.brand,
      s.brandNamed,
    ),
    400,
  );
}

/** A page with one form that posts back to the same address. */
function confirmPage(
  s: Services,
  page: { title: string; body: string; action: string; button: string; fields?: string },
) {
  const { title, body, action, button, fields = '' } = page;
  return layout(
    title,
    `<h1>${escape(title)}</h1>${body}<form method="post" action="${escape(action)}">${fields}<button class="primary" type="submit">${escape(button)}</button></form>`,
    '',
    s.brand,
    { sea: true, mark: s.brandNamed },
  );
}

export const guestRoutes: RouteModule = (app, s) => {
  const { guests } = s;
  const server = s.value.serverName;

  app.get('/unsubscribe', async (c) => {
    const token = tokenOf(c);
    const optOut = token ? await guests.optOut(token) : null;
    if (!optOut) return invalid(c, s);
    const who = optOut.askerName ?? 'the person who asked';
    return render(
      c,
      confirmPage(s, {
        title: 'Stop these emails',
        body: `<p>Choose which requests ${escape(server)} stops sending to this address. Requests waiting for you that it covers end now.</p>`,
        action: `/unsubscribe?t=${encodeURIComponent(token)}`,
        button: 'Stop these emails',
        fields: `<label><input type="radio" name="choice" value="asker" checked> Stop requests from ${escape(who)}</label>
<label><input type="radio" name="choice" value="all"> Stop all requests on ${escape(server)}</label>`,
      }),
    );
  });

  app.post('/unsubscribe', async (c) => {
    const token = tokenOf(c);
    const optOut = token ? await guests.optOut(token) : null;
    if (!optOut) return invalid(c, s);
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    // A mail client's one-click unsubscribe stops everything (RFC 8058).
    const all = form['List-Unsubscribe'] === 'One-Click' || form.choice === 'all';
    await guests.stop(optOut.claim, all ? 'all' : 'asker');
    return render(
      c,
      messagePage(
        'You won’t get these emails',
        all
          ? `${server} won’t email you requests from anyone any more.`
          : `${server} won’t email you requests from ${optOut.askerName ?? 'this person'} any more.`,
        s.brand,
        s.brandNamed,
      ),
    );
  });

  app.get('/requests/:id/decline', async (c) => {
    const token = tokenOf(c);
    const request = token ? await guests.declinable(c.req.param('id'), token) : null;
    if (!request) return gone(c, s);
    const asker = await s.auth.accounts.find(request.holderId);
    const who = asker?.name || asker?.username || 'Someone';
    return render(
      c,
      confirmPage(s, {
        title: `Decline ${who}’s request?`,
        body: `<p>${escape(who)}’s assistant asked for access to your data on ${escape(server)}. Declining shares nothing and tells them you declined.</p>`,
        action: `/requests/${encodeURIComponent(request.id)}/decline?t=${encodeURIComponent(token)}`,
        button: 'Decline',
      }),
    );
  });

  app.post('/requests/:id/decline', async (c) => {
    const token = tokenOf(c);
    const declined = token ? await guests.decline(c.req.param('id'), token) : null;
    if (!declined) return gone(c, s);
    const [owner, asker] = await Promise.all([
      s.auth.accounts.find(declined.ownerId),
      s.auth.accounts.find(declined.holderId),
    ]);
    const who = asker?.name || asker?.username || 'this person';
    // Then the opt-out, for someone who does not want to be asked again.
    const stop = owner
      ? await guests.unsubscribeUrl(owner.id, owner.email, declined.holderId)
      : null;
    return render(
      c,
      layout(
        'Declined',
        `<h1>Declined</h1><p>Nothing was shared. ${escape(who)} sees that you declined.</p>${
          stop
            ? `<p>Don’t want requests like this? You can stop them from ${escape(who)}, or from anyone on ${escape(server)}.</p><a class="button" href="${escape(stop)}">Stop these emails</a>`
            : ''
        }`,
        '',
        s.brand,
        { sea: true, mark: s.brandNamed },
      ),
    );
  });
};

/** A decline link for a request that no longer waits, or that this server did not make. */
function gone(c: Context, s: Services) {
  return render(
    c,
    messagePage(
      'This request no longer waits for you',
      'It was answered, withdrawn or ended, or this link was not made for it.',
      s.brand,
      s.brandNamed,
    ),
    400,
  );
}
