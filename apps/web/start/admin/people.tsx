import type { AdminData, AdminPerson, AdminResult } from '@embassys/contracts';
import { useState, type FormEvent } from 'react';
import { Link } from '../../app/router';
import { Avatar, Dialog, FormError, MoreMenu } from '../../app/ui/bits';
import { Icon } from '../../app/ui/icons';
import { Confirm, Copyable, day, field, Switch, useAdminAction } from './shared';

/**
 * People (D175): who waits for an admin's approval, the people and invites
 * with a menu each (role, a new sign-in link, removing), inviting someone,
 * and how new people join.
 */
export function People({
  data,
  link,
  onLink,
}: {
  data: AdminData;
  link: AdminResult['link'];
  onLink: (link: AdminResult['link']) => void;
}) {
  const shown = (result: AdminResult) => {
    if (result.link) onLink(result.link);
  };
  const rows = useAdminAction({ then: shown });
  const [removing, setRemoving] = useState<AdminPerson>();
  const [inviting, setInviting] = useState(false);
  const act = (path: string, body: object = {}) => void rows.run(path, body);
  const id = (value: string) => encodeURIComponent(value);
  const waiting = data.people.filter((person) => person.approval === 'pending');
  const people = data.people.filter((person) => person.approval !== 'pending');
  return (
    <>
      {link && (
        <div className="pane form account" role="status">
          <p className="note">{link.label} It is shown only now.</p>
          <Copyable value={link.url} label="Copy link" />
        </div>
      )}
      {waiting.length > 0 && (
        <section aria-labelledby="h-adm-waiting">
          <div className="hsh">
            <h2 id="h-adm-waiting">Waiting for you</h2>
            <span className="c">{waiting.length}</span>
          </div>
          <div className="slist hcard">
            {waiting.map((person) => (
              <div className="hrow" key={person.id} data-waiting={person.id}>
                <Avatar id={person.id} name={person.name || person.email} />
                <span className="t">
                  <span className="t1">
                    <b>{person.name || person.email}</b>
                  </span>
                  <span className="t2">{person.email} · waiting for approval</span>
                </span>
                <span className="adm-acts">
                  <button
                    type="button"
                    className="b sm tint"
                    disabled={rows.busy}
                    onClick={() => act(`/v1/admin/people/${id(person.id)}/decline`)}
                  >
                    Decline
                  </button>
                  <button
                    type="button"
                    className="b sm tint"
                    disabled={rows.busy}
                    onClick={() => act(`/v1/admin/people/${id(person.id)}/approve`)}
                  >
                    Approve
                  </button>
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
      <section aria-labelledby="h-adm-people">
        <div className="hsh">
          <h2 id="h-adm-people">People</h2>
          <span className="c">{people.length}</span>
        </div>
        <div className="slist hcard" data-people>
          {people.map((person) => {
            const self = person.id === data.me;
            const name = person.name || person.email;
            return (
              <div className="hrow" key={person.id} data-person={person.id}>
                <Avatar id={person.id} name={name} me={self} />
                <span className="t">
                  <span className="t1">
                    <b>{name}</b>
                    {self && <span className="adm-you"> (you)</span>}
                  </span>
                  <span className="t2">
                    {person.email}
                    {person.approval === 'declined' && ' · declined'}
                  </span>
                </span>
                <span className={'tag' + (person.role === 'admin' ? ' solid' : '')}>
                  {person.role === 'admin' ? 'Admin' : 'Member'}
                </span>
                <MoreMenu
                  label={`More for ${name}`}
                  items={[
                    ...(person.approval === 'declined'
                      ? [
                          {
                            label: 'Approve',
                            onSelect: () => act(`/v1/admin/people/${id(person.id)}/approve`),
                          },
                        ]
                      : []),
                    ...(self
                      ? []
                      : [
                          {
                            label: person.role === 'admin' ? 'Make member' : 'Make admin',
                            onSelect: () =>
                              act(`/v1/admin/people/${id(person.id)}/role`, {
                                role: person.role === 'admin' ? 'member' : 'admin',
                              }),
                          },
                        ]),
                    {
                      label: 'New sign-in link',
                      onSelect: () => act(`/v1/admin/people/${id(person.id)}/reset-link`),
                    },
                    ...(person.twoStep && !self
                      ? [
                          {
                            label: 'Turn off two-step sign-in',
                            onSelect: () => act(`/v1/admin/people/${id(person.id)}/two-step-off`),
                          },
                        ]
                      : []),
                    ...(self
                      ? []
                      : [{ label: 'Remove', danger: true, onSelect: () => setRemoving(person) }]),
                  ]}
                />
              </div>
            );
          })}
          {data.invites.map((pending) => (
            <div className="hrow" key={pending.id} data-invite={pending.id}>
              <span className="lead soft adm-q" aria-hidden="true">
                ?
              </span>
              <span className="t">
                <span className="t1">
                  <b>{pending.email}</b>
                </span>
                <span className="t2">
                  Invited as {pending.role === 'admin' ? 'admin' : 'member'} · link works until{' '}
                  {day(pending.expiresAt)}
                </span>
              </span>
              <span className="tag">Invited</span>
              <MoreMenu
                label={`More for ${pending.email}`}
                items={[
                  {
                    label: 'New link',
                    onSelect: () =>
                      act('/v1/admin/invites', { email: pending.email, role: pending.role }),
                  },
                  {
                    label: 'Cancel invite',
                    danger: true,
                    onSelect: () => act(`/v1/admin/invites/${id(pending.id)}/delete`),
                  },
                ]}
              />
            </div>
          ))}
          <div className="hfoot">
            <button type="button" className="hadd" onClick={() => setInviting(true)}>
              <span className="lead dash" aria-hidden="true">
                <Icon name="plus" />
              </span>
              Invite someone
            </button>
          </div>
        </div>
        <p className="note adm-note">
          Each row’s menu changes their role, makes a new sign-in link or removes them. An invite
          link works once, for 24 hours{data.mailVia ? ', and is emailed to them' : ''}.
        </p>
        <FormError error={rows.error} />
      </section>
      <Joining data={data} />
      <Invite
        open={inviting}
        mailed={!!data.mailVia}
        onClose={() => setInviting(false)}
        onLink={shown}
      />
      {removing && (
        <Confirm
          title={`Remove ${removing.name || removing.email}?`}
          text={`${removing.email} can no longer sign in. Their connections and their agents’ access are deleted too.`}
          action="Remove"
          path={`/v1/admin/people/${id(removing.id)}/delete`}
          onClose={() => setRemoving(undefined)}
        />
      )}
    </>
  );
}

/** A new invite link, for a member or an admin, shown once on the page. */
function Invite({
  open,
  mailed,
  onClose,
  onLink,
}: {
  open: boolean;
  mailed: boolean;
  onClose: () => void;
  onLink: (result: AdminResult) => void;
}) {
  const invite = useAdminAction({ then: onLink });
  const close = () => {
    invite.setError('');
    onClose();
  };
  const invited = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void invite
      .run('/v1/admin/invites', { email: field(form, 'email'), role: field(form, 'role') })
      .then((done) => done && close());
  };
  return (
    <Dialog title="Invite someone" open={open} onClose={close}>
      <form className="form" onSubmit={invited}>
        <label className="fld">
          <span>Email address</span>
          <input name="email" type="email" autoComplete="off" required autoFocus />
        </label>
        <label className="fld">
          <span>As</span>
          <select name="role" defaultValue="member">
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <p className="note">
          The link works once, for 24 hours.{mailed ? ' It is emailed to them too.' : ''}
        </p>
        <FormError error={invite.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="b sm primary" disabled={invite.busy}>
            Create invite link
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** How new people join: whether they wait for approval (D162), and open sign-up with the provider. */
function Joining({ data }: { data: AdminData }) {
  const change = useAdminAction();
  const approval = data.federationSettings?.signupApproval;
  const oidc = data.signIn.oidc;
  if (!approval && !oidc) return null;
  return (
    <section aria-labelledby="h-adm-joining">
      <div className="hsh">
        <h2 id="h-adm-joining">Joining</h2>
      </div>
      <div className="slist hcard">
        {approval && (
          <div className="hrow">
            <span className="t">
              <span className="t1">Approve new people</span>
            </span>
            <Switch
              label="Approve new people"
              on={approval === 'manual'}
              disabled={change.busy}
              onChange={(next) =>
                void change.run(`/v1/admin/federation/approval/${next ? 'on' : 'off'}`)
              }
            />
          </div>
        )}
        {oidc && (
          <Link className="hrow" to="/app/admin/sign-in">
            <span className="t">
              <span className="t1">Open sign-up</span>
              <span className="t2">Anyone {oidc.label} verifies can make an account</span>
            </span>
            <span className="hdue">{oidc.signUp === 'open' ? 'On' : 'Off'}</span>
            <Icon name="chevron" className="hchev" />
          </Link>
        )}
      </div>
      {approval && (
        <p className="note adm-note">
          {approval === 'manual'
            ? 'Someone who accepts an invite or signs up waits here until an admin approves them.'
            : 'Off: new people join at once.'}
        </p>
      )}
      <FormError error={change.error} />
    </section>
  );
}
