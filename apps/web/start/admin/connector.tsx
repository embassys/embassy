import type { AdminData, AdminService } from '@embassys/contracts';
import { useState } from 'react';
import { Link } from '../../app/router';
import { kindIcon } from '../../app/format';
import { FormError, Tile } from '../../app/ui/bits';
import { AccountTile } from '../../app/ui/entities';
import { Confirm, Section, Switch, useAdminAction } from './shared';

/**
 * A connector the server sets up once, such as Google, and the services it
 * offers (D43): any connector whose plugin has a setup guide (D109).
 */
export function Connector({ connector }: { connector: AdminData['connectors'][number] }) {
  const rows = useAdminAction();
  const [removing, setRemoving] = useState(false);
  const [turningOff, setTurningOff] = useState<AdminService>();
  const service = (slug: string, change: 'on' | 'off') =>
    `/v1/admin/services/${encodeURIComponent(slug)}/${change}`;
  const guide = `/app/admin/${encodeURIComponent(connector.id)}`;
  const { saved, noun, brokered } = connector;
  // Its services work only once the connector is set up, whatever their switch says.
  const ready = !!saved || brokered;
  return (
    <Section id={`connector-${connector.id}`} title={connector.displayName}>
      <div className="slist">
        <article className="srow xrow acrow">
          <AccountTile slug={connector.id} name={connector.displayName} size="lg" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">{connector.displayName}</h3>
            </div>
            <span className="ac-line">
              {brokered && !saved
                ? 'Managed by the deployment: people connect their accounts through it.'
                : saved
                  ? saved.map((one) => `${one.label} ${one.value}`).join(' · ') || `${noun} saved`
                  : `Optional. Set it up if people should connect their ${connector.displayName} accounts: about five minutes, once for the whole server.`}
            </span>
          </div>
          <span className="xf">
            <span className="ac-acts">
              {!brokered && (
                <Link className={saved ? 'lnk' : 'b sm primary'} to={guide}>
                  {saved ? 'Open setup guide' : `Set up ${connector.displayName}`}
                </Link>
              )}
              {saved && (
                <button type="button" className="lnk danger" onClick={() => setRemoving(true)}>
                  Remove {noun}
                </button>
              )}
            </span>
          </span>
        </article>
        {connector.services.map((one) => (
          <article className="srow xrow acrow" key={one.slug} data-service={one.slug}>
            <Tile icon={kindIcon(one.slug)} className="av tile-av" />
            <div className="t">
              <div className="nm ac-name">
                <h3 className="ct">{one.name}</h3>
              </div>
              <span className="ac-line">
                {!ready
                  ? `Not set up: set up ${connector.displayName} first.`
                  : one.on
                    ? 'People can connect it, and agents can use it with their permission.'
                    : 'Off: nothing is read or sent through it, and nobody can connect it. Accounts and permissions stay.'}
              </span>
            </div>
            <span className="xf">
              {ready ? (
                <Switch
                  label={one.name}
                  on={one.on}
                  disabled={rows.busy}
                  onChange={(on) =>
                    on ? void rows.run(service(one.slug, 'on')) : setTurningOff(one)
                  }
                />
              ) : (
                <span className="st amb">Not set up</span>
              )}
            </span>
          </article>
        ))}
      </div>
      <FormError error={rows.error} />
      {turningOff && (
        <Confirm
          title={`Turn off ${turningOff.name}?`}
          text={`Nothing is read or sent through ${turningOff.name} and nobody can connect it until you turn it on again. People’s accounts and permissions stay, and work again then.`}
          action="Turn off"
          path={service(turningOff.slug, 'off')}
          onClose={() => setTurningOff(undefined)}
        />
      )}
      {removing && (
        <Confirm
          title={`Remove the ${connector.displayName} ${noun}?`}
          text={`Connected ${connector.displayName} accounts stop working until you add ${article(noun)} ${noun} again.`}
          action={`Remove ${noun}`}
          path={`/v1/admin/connectors/${encodeURIComponent(connector.id)}/delete`}
          onClose={() => setRemoving(false)}
        />
      )}
    </Section>
  );
}

/** `a client`, `an API key`. */
const article = (noun: string) => (/^[aeiouAEIOU]/.test(noun) ? 'an' : 'a');
