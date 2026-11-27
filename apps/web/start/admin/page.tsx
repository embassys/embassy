/**
 * The server's admin pages in the app (D40, D175): an overview with what
 * needs an admin and a row per setting, each opening its own page: People
 * (people, invites and joining), Access (how people and assistants sign in),
 * Services (each connector the server sets up once, such as Google, with the
 * services it offers), Email, and Server (the Embassys listing, then its own
 * settings and limits, updates and the deploy secret), a file per section here.
 */
import type { AdminData, AdminResult } from '@embassys/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from '../../app/router';
import { Loading, Notice } from '../../app/ui/bits';
import { Icon } from '../../app/ui/icons';
import { Connector } from './connector';
import { Email } from './email';
import { People } from './people';
import { Server } from './server';
import { adminQuery, Section } from './shared';
import { Overview } from './overview';
import { Updates } from './updates';
import { Access } from './sign-in';

export { adminQuery };

/** The admin pages, by the address each opens at, with what each page says it is for. */
export const ADMIN_PAGES = [
  { id: 'overview', label: 'Server admin', path: '/app/admin', lede: '' },
  { id: 'people', label: 'People', path: '/app/admin/people', lede: 'Who can use {server}.' },
  {
    id: 'access',
    label: 'Sign-in',
    path: '/app/admin/access',
    lede: 'How people and their agents sign in.',
  },
  {
    id: 'services',
    label: 'Services',
    path: '/app/admin/services',
    lede: 'What people can connect.',
  },
  { id: 'email', label: 'Email', path: '/app/admin/email', lede: 'Who sends this server’s email.' },
  {
    id: 'server',
    label: 'Server',
    path: '/app/admin/server',
    lede: 'Its name, address, limits and listing.',
  },
] as const;

export type AdminPageId = (typeof ADMIN_PAGES)[number]['id'];

export function AdminPage({ page }: { page: AdminPageId }) {
  const { data, error } = useQuery(adminQuery);
  if (error) return <Notice tone="error">{error.message}</Notice>;
  if (!data) return <Loading />;
  return <Admin data={data} page={page} />;
}

function Admin({ data, page }: { data: AdminData; page: AdminPageId }) {
  const [link, setLink] = useState<AdminResult['link']>();
  const shown = ADMIN_PAGES.find((one) => one.id === page)!;
  if (page === 'overview') return <Overview data={data} />;
  return (
    <div className="narrow wide accounts admin adm2">
      <Link className="back-lnk" to="/app/admin">
        <Icon name="back" />
        Server admin
      </Link>
      <header className="vh">
        <div>
          <h1>{shown.label}</h1>
          <p>{shown.lede.replace('{server}', data.serverName)}</p>
        </div>
      </header>
      {page === 'people' && <People data={data} link={link} onLink={setLink} />}
      {page === 'access' && <Access data={data} />}
      {page === 'services' &&
        (data.connectors.length ? (
          data.connectors.map((connector) => <Connector key={connector.id} connector={connector} />)
        ) : (
          <p className="note">This server offers no service that needs setting up.</p>
        ))}
      {page === 'email' && <Email data={data} />}
      {page === 'server' && (
        <>
          {data.rotation === 'rotated' && (
            <Notice tone="info">
              The new deploy secret is in use. Delete EMBASSY_SECRET_PREVIOUS from your provider’s
              settings now.
            </Notice>
          )}
          <Server data={data} />
          <Updates data={data} />
          <Section id="secret" title="Deploy secret">
            <p className="note">
              The server’s keys come from EMBASSY_SECRET in your provider’s settings. If it leaked:
              rename it to EMBASSY_SECRET_PREVIOUS, add a new EMBASSY_SECRET with a new random value
              (keep it in your password manager), and redeploy. This page then says when to delete
              the old one.
            </p>
          </Section>
        </>
      )}
    </div>
  );
}
