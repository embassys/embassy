import type { AdminData } from '@embassys/contracts';
import { Link } from '../../app/router';
import { Tile } from '../../app/ui/bits';
import { Icon, type IconName } from '../../app/ui/icons';

/** A row of the overview: an icon, what it is, a line under it, and where it opens. */
interface Row {
  icon: IconName;
  title: string;
  line: string;
  to: string;
  pill?: string;
  amber?: boolean;
}

/** A number of things, with its noun. */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The waits a held write can have, in the words the overview uses. */
function wait(minutes: number): string {
  if (minutes % (24 * 60) === 0) return count(minutes / (24 * 60), 'day', 'days');
  if (minutes % 60 === 0) return count(minutes / 60, 'hour', 'hours');
  return count(minutes, 'minute', 'minutes');
}

/** A pasted secret's warning starts this many days before the day it stops working (R18). */
const EXPIRY_WARNING_DAYS = 30;

/**
 * What needs an admin now: people waiting to join, an update, a secret to
 * delete or one about to expire, a provider down.
 */
export function needs(data: AdminData, today = new Date()): Row[] {
  const rows: Row[] = [];
  const waiting = data.people.filter((p) => p.approval === 'pending');
  if (waiting.length)
    rows.push({
      icon: 'users',
      title:
        waiting.length === 1
          ? `${waiting[0]!.name || waiting[0]!.email} wants to join`
          : `${waiting.length} people waiting to join`,
      line: waiting.map((p) => p.name || p.email).join(', '),
      to: '/app/admin/people',
      pill: 'Review',
      amber: true,
    });
  const { state, latest, minimum, action } = data.updates;
  const how = action ? 'Update now' : 'How to update';
  if (state === 'required' || state === 'available')
    rows.push({
      icon: 'arrowin',
      title: `Update to ${latest ?? minimum}`,
      line:
        state === 'required'
          ? `Other servers refuse this one until it updates · ${how.toLowerCase()}`
          : how,
      to: '/app/admin/server#updates',
      amber: state === 'required',
    });
  if (data.rotation === 'rotated')
    rows.push({
      icon: 'lock',
      title: 'Delete the previous deploy secret',
      line: 'The new one is in use: delete EMBASSY_SECRET_PREVIOUS',
      to: '/app/admin/server#secret',
    });
  for (const c of data.connectors) {
    if (!c.expires) continue;
    const left = Math.ceil(
      (Date.parse(`${c.expires.on}T00:00:00Z`) - today.getTime()) / 86_400_000,
    );
    if (!(left <= EXPIRY_WARNING_DAYS)) continue;
    rows.push({
      icon: 'clock',
      title:
        left > 0
          ? `${c.displayName}’s ${c.expires.what} expires in ${count(left, 'day', 'days')}`
          : `${c.displayName}’s ${c.expires.what} expired`,
      line:
        (left > 0
          ? `${c.displayName} stops working for everyone on ${c.expires.on}`
          : `${c.displayName} stopped working for everyone on ${c.expires.on}`) +
        ' · add a new one and paste it',
      to: `/app/admin/${c.id}`,
      amber: true,
    });
  }
  if (data.signIn.oidc && !data.signIn.available)
    rows.push({
      icon: 'key',
      title: `${data.signIn.oidc.label} isn’t answering`,
      line: 'People can’t sign in with it until it does',
      to: '/app/admin/access',
      amber: true,
    });
  if (data.centralName && data.listed === 'suspended')
    rows.push({
      icon: 'globe',
      title: `${data.centralName} suspended this server`,
      line: 'Other servers can’t reach it',
      to: '/app/admin/server#federation',
      amber: true,
    });
  return rows;
}

/** A row a setting, each opening its page. */
function settings(data: AdminData): Row[] {
  const members = data.people.filter((p) => p.approval !== 'pending' && p.approval !== 'declined');
  const { oidc, password } = data.signIn;
  const central = data.centralName;
  const rows: Row[] = [
    {
      icon: 'users',
      title: 'People',
      line: [
        count(members.length, 'person', 'people'),
        data.invites.length ? count(data.invites.length, 'invite', 'invites') : '',
      ]
        .filter(Boolean)
        .join(', '),
      to: '/app/admin/people',
    },
    {
      icon: 'key',
      title: 'Sign-in',
      line: [oidc ? oidc.label : 'No sign-in provider', password ? 'passwords on' : 'passwords off']
        .filter(Boolean)
        .join(' · '),
      to: '/app/admin/access',
    },
    {
      icon: 'plug',
      title: 'Services',
      line: data.connectors.length
        ? data.connectors
            .map((c) => {
              const on = c.services.filter((s) => s.on).map((s) => s.name);
              if (!c.brokered && !c.saved) return `${c.displayName}: not set up`;
              return `${c.displayName}: ${on.length ? on.join(', ') + ' on' : 'all off'}`;
            })
            .join(' · ')
        : 'Nothing to set up',
      to: '/app/admin/services',
    },
    {
      icon: 'mail',
      title: 'Email',
      line:
        data.mailVia === null
          ? 'Not set up: invites and requests are not emailed'
          : data.mailVia === 'central'
            ? `Through ${central ?? 'central'}`
            : `${data.mailVia}${data.mailFrom ? `, from ${data.mailFrom}` : ''}`,
      to: '/app/admin/email',
    },
    {
      icon: 'gear',
      title: 'Server',
      line: `Name, address and limits · held writes wait ${wait(data.writeReviewMinutes)}`,
      to: '/app/admin/server',
    },
  ];
  if (central && data.portalUrl)
    rows.push({
      icon: 'globe',
      title: `Listing on ${central}`,
      line: data.federation
        ? `Listed as ${data.federation}${data.federationSettings ? (data.federationSettings.acceptsExternal ? ' · open to other servers' : ' · private') : ''}`
        : 'Not listed',
      to: '/app/admin/server#federation',
    });
  rows.push({
    icon: 'lock',
    title: 'Deploy secret',
    line: 'If it leaked, how to change it',
    to: '/app/admin/server#secret',
  });
  return rows;
}

/** Each row opens its page; one with a section (`#updates`) is a plain link, so the page scrolls to it. */
function Rows({ rows, label }: { rows: Row[]; label: string }) {
  return (
    <div className="slist hcard adm-rows" aria-label={label}>
      {rows.map((row) => {
        const inner = (
          <>
            <Tile icon={row.icon} className={'lead soft' + (row.amber ? ' amb' : '')} />
            <span className="t">
              <span className="t1">
                <b>{row.title}</b>
              </span>
              <span className="t2">{row.line}</span>
            </span>
            {row.pill && <span className="ypill amb">{row.pill}</span>}
            <Icon name="chevron" className="hchev" />
          </>
        );
        return row.to.includes('#') ? (
          <a key={row.title} className="hrow" href={row.to}>
            {inner}
          </a>
        ) : (
          <Link key={row.title} className="hrow" to={row.to}>
            {inner}
          </Link>
        );
      })}
    </div>
  );
}

/** Server admin's first page (D175): the server, what needs an admin, and a row per setting. */
export function Overview({ data }: { data: AdminData }) {
  const central = data.centralName;
  const host = data.publicUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const tags: { text: string; ok?: boolean }[] = [];
  if (central && data.federation && data.listed === 'active')
    tags.push({ text: `Listed on ${central} as ${data.federation}`, ok: true });
  if (data.federationSettings) {
    tags.push({ text: data.federationSettings.acceptsExternal ? 'Public' : 'Private' });
    if (data.federationSettings.signupApproval === 'manual')
      tags.push({ text: 'New people need approval' });
  }
  const now = needs(data);
  return (
    <div className="narrow wide admin adm2 adm-home">
      <header className="vh">
        <div>
          <h1>Server admin</h1>
        </div>
      </header>
      <section className="card adm-me" aria-label="This server">
        <span className="adm-mark" aria-hidden="true">
          {(data.serverName.trim()[0] ?? '?').toUpperCase()}
        </span>
        <div className="t">
          <h2>{data.serverName}</h2>
          <span className="sub">
            {host} · version {data.updates.running}
          </span>
          {tags.length > 0 && (
            <span className="adm-tags">
              {tags.map((tag) => (
                <span key={tag.text} className={'tag' + (tag.ok ? ' ok' : '')}>
                  {tag.text}
                </span>
              ))}
            </span>
          )}
        </div>
        <Link className="b sm tint" to="/app/admin/server">
          Edit
        </Link>
      </section>
      {now.length > 0 && (
        <section aria-labelledby="h-adm-needs">
          <div className="hsh">
            <h2 id="h-adm-needs">Needs you</h2>
            <span className="n">{now.length}</span>
          </div>
          <Rows rows={now} label="Needs you" />
        </section>
      )}
      <section aria-labelledby="h-adm-settings">
        <div className="hsh">
          <h2 id="h-adm-settings">Settings</h2>
        </div>
        <Rows rows={settings(data)} label="Settings" />
      </section>
    </div>
  );
}
