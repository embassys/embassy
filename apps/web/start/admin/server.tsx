import type { AdminData } from '@embassys/contracts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FormError } from '../../app/ui/bits';
import { Confirm, field, Section, Switch, useAdminAction } from './shared';

/** How central lists this server, naming central as the deployment does (D112). */
const LISTED: Record<NonNullable<AdminData['listed']>, (central: string) => string> = {
  active: (central) => `Listed on ${central}.`,
  pending: (central) => `Waiting for ${central} to approve this server.`,
  suspended: (central) => `${central} has suspended this server.`,
  outdated: (central) =>
    `${central} lists this server as outdated: other servers refuse it until it updates (see Updates).`,
  unlisted: (central) => `Not listed on ${central} yet. Press Connect to ${central}.`,
  unknown: (central) => `${central} could not be reached to check this server.`,
};

/** The waits an admin can choose for a held write, in minutes. */
const WAITS: [number, string][] = [
  [10, '10 minutes'],
  [60, '1 hour'],
  [4 * 60, '4 hours'],
  [12 * 60, '12 hours'],
  [24 * 60, '24 hours'],
  [2 * 24 * 60, '2 days'],
  [3 * 24 * 60, '3 days'],
  [7 * 24 * 60, '7 days'],
];

/** How long a write held for someone to confirm waits before it lapses (D57). */
function WriteReview({ minutes }: { minutes: number }) {
  const known = WAITS.some(([value]) => value === minutes);
  return (
    <div role="group" aria-label="Held writes">
      <h3 className="ct">Held writes</h3>
      <label className="fld">
        <span>Writes wait for a confirmation for</span>
        <select name="minutes" defaultValue={String(minutes)}>
          {!known && <option value={String(minutes)}>{minutes} minutes</option>}
          {WAITS.map(([value, label]) => (
            <option key={value} value={String(value)}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className="note">
        When someone checks each email or event before it is sent or added, it waits this long for
        them, and never past the end of its permission. Then it lapses and the agent asks again.
      </p>
    </div>
  );
}

/** The custom connectors switch (D208), off until the admin chooses. */
function CustomConnectors({ mode }: { mode: AdminData['customConnectors'] }) {
  return (
    <div role="group" aria-label="Custom connectors">
      <h3 className="ct">Custom connectors</h3>
      <label className="fld">
        <span>Connectors people build themselves</span>
        <select name="customConnectors" defaultValue={mode}>
          <option value="off">Off</option>
          <option value="approved">Approved only</option>
          <option value="on">On</option>
        </select>
      </label>
      <p className="note">
        Off: only the built-in connectors. Approved only: connectors a reviewer approved can be
        used, and nobody can sign up to build one. On: anyone can build a connector and use it
        themselves, and ask for review to share it.
      </p>
    </div>
  );
}

/** Each limit's label, in the order shown; the server names them (D136). */
const LIMITS: { group: string; limits: [string, string][] }[] = [
  {
    group: 'Each account’s agents',
    limits: [
      ['toolCallsPerMinute', 'Tool calls a minute'],
      ['toolCallsPerHour', 'Tool calls an hour'],
      ['newPeoplePerDay', 'New people asked a day'],
      ['newPeoplePerWeek', 'New people asked a week'],
      ['waitsPerMinute', 'Calls waiting for an answer a minute'],
      ['webhookTestsPerHour', 'Webhook checks an hour'],
    ],
  },
  {
    group: 'Other servers',
    limits: [
      ['serverCallsPerMinute', 'Calls from one server a minute'],
      ['serverPersonCallsPerMinute', 'Calls from one person there a minute'],
      ['serverWaitsPerMinute', 'Calls from one server waiting for an answer a minute'],
    ],
  },
  {
    group: 'Notifications',
    limits: [
      ['guestEmailsPerDay', 'Request emails a day to someone who never signed in'],
      ['requestEmailsPerAskerPerHour', 'Request emails an hour about one person asking'],
      ['pushesPerAskerPerHour', 'Pushes an hour about one person asking'],
    ],
  },
];

/** What the notification caps are, which apply with the deployment's own limiter too. */
const NOTIFICATION_CAPS = new Set(['requestEmailsPerAskerPerHour', 'pushesPerAskerPerHour']);

/** The default limiter's numbers and the notification caps (D136). */
function Limits({ limits }: { limits: AdminData['limits'] }) {
  return (
    <div role="group" aria-label="Limits">
      <h3 className="ct">Limits</h3>
      <p className="note">
        {limits.ownLimiter
          ? 'This server’s deployment sets its own limits, so only the notification caps here apply.'
          : 'How much one account or one other server can make this server do. A call over a limit is refused until its time is up. 0 means no limit.'}
      </p>
      {LIMITS.map(({ group, limits: shown }) => (
        <div key={group} role="group" aria-label={group}>
          <h4 className="ct">{group}</h4>
          <div className="limit-grid">
            {shown.map(([name, label]) => (
              <label key={name} className="fld">
                <span>{label}</span>
                <input
                  name={name}
                  type="number"
                  min={0}
                  step={1}
                  required
                  disabled={limits.ownLimiter && !NOTIFICATION_CAPS.has(name)}
                  defaultValue={String(limits.values[name] ?? limits.defaults[name] ?? 0)}
                  placeholder={String(limits.defaults[name] ?? '')}
                />
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Once joined: whether people on other servers can send requests (D162); whether new people wait is on People. */
function FederationChoices({
  central,
  choices,
}: {
  central: string;
  choices: NonNullable<AdminData['federationSettings']>;
}) {
  const change = useAdminAction();
  const rows: { label: string; path: string; on: boolean; onText: string; offText: string }[] = [
    {
      label: 'Public',
      path: '/v1/admin/federation/public',
      on: choices.acceptsExternal,
      onText: `People on other ${central} servers can send requests to people here.`,
      offText: 'Off: only people on this server can send requests here.',
    },
  ];
  return (
    <>
      <div className="slist">
        {rows.map((row) => (
          <article className="srow xrow acrow" key={row.path}>
            <div className="t">
              <div className="nm ac-name">
                <h3 className="ct">{row.label}</h3>
              </div>
              <span className="ac-line">{row.on ? row.onText : row.offText}</span>
            </div>
            <span className="xf">
              <Switch
                label={row.label}
                on={row.on}
                disabled={change.busy}
                onChange={(next) => void change.run(`${row.path}/${next ? 'on' : 'off'}`)}
              />
            </span>
          </article>
        ))}
      </div>
      <FormError error={change.error} />
    </>
  );
}

/**
 * Back from central's portal (D165): its code, or why there is none, and the
 * state this server sealed, handed to the server once; then the address bar
 * loses them, so a reload doesn't send them again.
 */
function useConnectReturn() {
  const finish = useAdminAction();
  const sent = useRef(false);
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const state = query.get('state');
    if (sent.current || !state || !(query.has('code') || query.has('error'))) return;
    sent.current = true;
    history.replaceState(history.state, '', `${location.pathname}#federation`);
    void finish.run('/v1/admin/federation/connect/finish', {
      state,
      code: query.get('code') ?? '',
      error: query.get('error') ?? '',
    });
  }, [finish]);
  return finish;
}

/** The server's name, address, contact, policies, held writes and federation. */
export function Server({ data }: { data: AdminData }) {
  const save = useAdminAction();
  const federation = useAdminAction();
  const [leaving, setLeaving] = useState(false);
  const [withKey, setWithKey] = useState(false);
  const back = useConnectReturn();
  const central = data.centralName;
  // One Save for the page: held writes, custom connectors, limits, then the server itself, whose new address moves the page.
  const saved = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void save.run([
      ['/v1/admin/write-review', { minutes: field(form, 'minutes') }],
      ['/v1/admin/custom-connectors', { mode: field(form, 'customConnectors') }],
      [
        '/v1/admin/limits',
        Object.fromEntries(
          LIMITS.flatMap(({ limits: shown }) => shown.map(([name]) => [name, field(form, name)])),
        ),
      ],
      [
        '/v1/admin/server',
        {
          serverName: field(form, 'serverName'),
          publicUrl: field(form, 'publicUrl'),
          contact: field(form, 'contact'),
          privacyUrl: field(form, 'privacyUrl'),
          termsUrl: field(form, 'termsUrl'),
        },
      ],
    ]);
  };
  // Connect (D165) goes to central to sign in and press Allow; a pasted key registers here.
  const joined = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void (withKey
      ? federation.run('/v1/admin/federation', {
          name: field(form, 'name'),
          apiKey: field(form, 'apiKey'),
        })
      : federation.run('/v1/admin/federation/connect', { name: field(form, 'name') }));
  };
  // The listing on Embassys comes first, above the server's own settings.
  return (
    <>
      {central && data.portalUrl && (
        <Section id="federation" title={`Listing on ${central}`}>
          <form className="pane form account" aria-label="Federation" onSubmit={joined}>
            <p className="note">
              Optional. Lists this server on {central}, so it can send email and notifications
              through {central}. Choose its name, then connect: you sign in to {central} (or sign
              up) and allow it there.
            </p>
            <label className="fld">
              <span>Name on {central}</span>
              <input
                name="name"
                required
                defaultValue={data.federation ?? ''}
                placeholder="Not registered"
              />
            </label>
            {withKey && (
              <>
                <label className="fld">
                  <span>API key</span>
                  <input
                    name="apiKey"
                    type="password"
                    autoComplete="off"
                    required={!data.federationKey}
                    placeholder={data.federationKey ? 'Saved' : 'emb_live_…'}
                  />
                </label>
                <p className="note">
                  From <a href={data.portalUrl}>{central}’s portal</a>, under Account & API keys.
                </p>
              </>
            )}
            {data.listed && <p className="note">{LISTED[data.listed](central)}</p>}
            <FormError error={federation.error || back.error} />
            <div className="acts-row">
              <button type="submit" className="b primary" disabled={federation.busy || back.busy}>
                {withKey ? 'Register' : `Connect to ${central}`}
              </button>
              <button type="button" className="b quiet" onClick={() => setWithKey(!withKey)}>
                {withKey ? `Connect instead` : 'Use an API key'}
              </button>
              {data.federation && (
                <button type="button" className="b" onClick={() => setLeaving(true)}>
                  Leave the federation
                </button>
              )}
            </div>
          </form>
          {data.federationSettings && (
            <FederationChoices central={central} choices={data.federationSettings} />
          )}
        </Section>
      )}
      <Section id="server" title="Server">
        <form className="pane form account" aria-label="Server" onSubmit={saved}>
          <label className="fld">
            <span>Name</span>
            <input name="serverName" required maxLength={80} defaultValue={data.serverName} />
          </label>
          <label className="fld">
            <span>Address</span>
            <input name="publicUrl" type="url" required defaultValue={data.publicUrl} />
          </label>
          <p className="note">
            Changing it signs agents out: reconnect them, and change the redirect addresses in each
            connector’s setup too.
          </p>
          <label className="fld">
            <span>Contact email</span>
            <input
              name="contact"
              type="email"
              defaultValue={data.contact ?? ''}
              placeholder={data.contactFallback ?? ''}
            />
          </label>
          <p className="note">
            Shown on the <a href="/privacy">privacy</a> and <a href="/terms">terms</a> pages. Empty
            uses the first admin’s email.
          </p>
          <label className="fld">
            <span>Your own privacy policy (optional)</span>
            <input
              name="privacyUrl"
              type="url"
              defaultValue={data.privacyUrl ?? ''}
              placeholder="Use the built-in page"
            />
          </label>
          <label className="fld">
            <span>Your own terms (optional)</span>
            <input
              name="termsUrl"
              type="url"
              defaultValue={data.termsUrl ?? ''}
              placeholder="Use the built-in page"
            />
          </label>
          <WriteReview minutes={data.writeReviewMinutes} />
          <CustomConnectors mode={data.customConnectors} />
          <Limits limits={data.limits} />
          <FormError error={save.error} />
          <div className="acts-row">
            <button type="submit" className="b primary" disabled={save.busy}>
              Save
            </button>
          </div>
        </form>
      </Section>
      {leaving && (
        <Confirm
          title={`Leave the ${central ?? ''} federation?`}
          text={`This server stops sending email through ${central ?? 'its'} central.`}
          action="Leave"
          path="/v1/admin/federation/delete"
          onClose={() => setLeaving(false)}
        />
      )}
    </>
  );
}
