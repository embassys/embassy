import type { Asking } from '@embassys/contracts';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '../../app/router';
import { Loading } from '../../app/ui/bits';
import { useEffect, useRef, useState } from 'react';
import { api, APIError } from '../../app/api';
import { clearBrowserStorage } from '../../app/browser-storage';
import {
  accountKeys,
  askPhone,
  endPhoneAsk,
  keysView,
  openRoot,
  type HandedKey,
  type PhoneAsk,
} from '../../app/keys';
import { useBrand } from '../../app/brand';
import { AgentFace, brandOfClient } from '../../app/ui/agentMark';
import { Notice } from '../../app/ui/bits';
import { Icon } from '../../app/ui/icons';
import { SeaPage } from '../../app/ui/SeaPage';
import { follow, Message, oauthQuery, read, send } from '../signin';

/**
 * An assistant asks to use this server for the signed-in person. The request
 * stays in the address, signed, for the decision to carry back.
 */
/** What an agent can do once connected (D177): the same for every agent, within what you allow. */
const CAN = [
  ['Use your connectors', 'As you set on its page under Agents'],
  ['Use what others share with you', 'Only what each permission allows'],
  ['Ask people for access for you', 'They see your name and its reason'],
] as const;

type ConsentData =
  | { asking: Asking; server: string }
  | { refused: { title: string; text: string } };

export function ConsentPage() {
  const { search } = useLocation();
  const { data } = useQuery<ConsentData | null>({
    queryKey: ['consent', search],
    queryFn: async () => {
      try {
        const [asking, info] = await Promise.all([
          read<Asking>(`/app/api/consent${search}`, { quiet: true, expected: [400, 401, 404] }),
          read<{ server_name?: string | null }>('/app/api/sign-in', { quiet: true }),
        ]);
        return { asking, server: info.server_name ?? 'this server' };
      } catch (failure) {
        if (!(failure instanceof APIError)) throw failure;
        if (failure.status === 401) {
          location.replace(`/app/login${search}`);
          return null;
        }
        return {
          refused: {
            title: failure.status === 404 ? 'Unknown app' : 'Nothing to approve',
            text: failure.message,
          },
        };
      }
    },
    staleTime: 0,
  });
  if (!data) return <Loading label="Loading…" />;
  return <ConsentInner data={data} />;
}

function ConsentInner({ data }: { data: ConsentData }) {
  const brand = useBrand();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Locked accounts open for the app only with a device's passkey (D201).
  const [unlockFailed, setUnlockFailed] = useState(false);
  // Or with one of the person's phones (D231): the ask waiting for it, and which devices they have.
  const [phone, setPhone] = useState<PhoneAsk | null>(null);
  const [devices, setDevices] = useState<{ passkey: boolean; app: boolean }>();
  const asked = useRef(false);
  const locked = 'asking' in data ? data.asking.locked : false;
  const startPhone = () => {
    setError('');
    setBusy(false);
    (async () => {
      const { id } = await api<{ id: string }>('/v1/me', 'GET', undefined, { quiet: true });
      const clientId = new URLSearchParams(location.search).get('client_id') ?? '';
      setPhone(await askPhone(id, clientId));
    })().catch((failure: Error) => setError(failure.message));
  };
  // A person with a phone among their devices is asked there at once.
  useEffect(() => {
    if (!locked || asked.current) return;
    asked.current = true;
    keysView()
      .then((view) => {
        const kinds = { passkey: false, app: false };
        for (const d of view.devices) kinds[d.kind] = true;
        setDevices(kinds);
        if (kinds.app) startPhone();
      })
      .catch(() => setDevices({ passkey: true, app: false }));
  }, [locked]);
  // While the phone is asked: once it answers, the decision goes with its keys.
  useEffect(() => {
    if (!phone) return;
    let stopped = false;
    phone
      .answer(() => stopped)
      .then((handed) => {
        if (handed) connect(handed);
      })
      .catch((failure: Error) => {
        if (!stopped) {
          setPhone(null);
          setError(failure.message);
        }
      });
    return () => {
      stopped = true;
    };
  }, [phone]);
  if (!('asking' in data)) return <Message title={data.refused.title} text={data.refused.text} />;
  const { asking, server } = data;
  const app = asking.client_name;
  const connect = (handed: HandedKey[]) => {
    setBusy(true);
    follow('/oauth2/consent', { accept: true, account_keys: handed }, '/app/home').catch(
      (failure: Error) => {
        setError(failure.message);
        setBusy(false);
      },
    );
  };
  const decide = (accept: boolean, unlock = accept && asking.locked) => {
    setBusy(true);
    setError('');
    (async () => {
      if (phone) {
        setPhone(null);
        await endPhoneAsk().catch(() => undefined);
      }
      if (!unlock) return follow('/oauth2/consent', { accept }, '/app/home');
      const handed = await unlocked().catch((failure: Error) => {
        setUnlockFailed(true);
        throw failure;
      });
      return follow('/oauth2/consent', { accept, account_keys: handed }, '/app/home');
    })().catch((failure: Error) => {
      // A cancelled passkey prompt says nothing.
      if (failure.name !== 'NotAllowedError') setError(failure.message);
      setBusy(false);
    });
  };
  const usePasskey = () => {
    setPhone(null);
    endPhoneAsk().catch(() => undefined);
  };
  // The app on this phone, when the page is on one: a tap opens the ask there.
  const here = phone?.apps.find((a) => a.platform === phonePlatform());
  // Signs this browser out, the provider too where the deployment says how,
  // and starts the same request again at the sign-in page.
  const anotherAccount = () => {
    setBusy(true);
    setError('');
    send<{ logout_url: string }>('/auth/logout', { oauth_query: oauthQuery() })
      .then((result) => {
        // Nothing the app kept stays in this browser (D228).
        clearBrowserStorage();
        location.assign(result.logout_url);
      })
      .catch((failure: Error) => {
        setError(failure.message);
        setBusy(false);
      });
  };
  return (
    <SeaPage open>
      <div className="cs" data-consent>
        {/* Shape for the kind (D219): the agent's arch, with its maker's mark when its address names one, and the server's round mark. */}
        <div className="cs-tiles" aria-hidden="true">
          <span className="cs-tile app">
            <AgentFace brand={brandOfClient(asking.client_uri)} color="" />
          </span>
          <span className="cs-dots">
            <i />
            <i />
            <i />
          </span>
          {brand.favicon ? (
            <img className="cs-tile srv srv-ic" src={brand.favicon} alt="" />
          ) : (
            <span className="cs-tile srv srv-ic own" />
          )}
        </div>
        <h1 className="cs-h">
          {app} wants to connect to {server}
        </h1>
        {/* The browser may still be signed in from before, as someone else. */}
        <p className="cs-who">
          Signed in as <b>{signedInAs(asking.signed_in)}</b> ·{' '}
          <button type="button" className="lnk" disabled={busy} onClick={anotherAccount}>
            Not you?
          </button>
        </p>
        <div className="card cs-card">
          <div className="cs-top">
            <span className="rq-ic" aria-hidden="true">
              <Icon name="link" />
            </span>
            <div>
              <p className="cs-k">Once connected, {app} can</p>
              <p className="cs-big">
                Act <b>for you</b>, within what you allow
              </p>
            </div>
          </div>
          <ul className="cs-rows">
            {CAN.map(([what, how]) => (
              <li key={what}>
                <b>{what}</b>
                <span>{how}</span>
              </li>
            ))}
          </ul>
        </div>
        <details className="cs-more">
          <summary>Request details</summary>
          <p>
            {asking.client_uri && <span>{asking.client_uri} · </span>}
            Requested: {asking.scopes.join(', ') || 'basic access'}
          </p>
        </details>
        {error && <Notice tone="error">{error}</Notice>}
        {asking.locked && phone && (
          <div className="cs-info cs-phone" data-phone>
            <Icon name="lock" />
            <div>
              <p>
                Your accounts have advanced protection. We sent a request to your phone. Type this
                number there:
              </p>
              <p className="cs-code" data-sign-in-code>
                {phone.code}
              </p>
              {here && (
                <a className="b primary cs-open" href={here.url} data-open-app>
                  Open Embassys app
                </a>
              )}
              <p className="cs-wait-line">
                Waiting for your phone…
                {devices?.passkey && (
                  <>
                    {' · '}
                    <button type="button" className="lnk" disabled={busy} onClick={usePasskey}>
                      Use a passkey instead
                    </button>
                  </>
                )}
              </p>
            </div>
          </div>
        )}
        {asking.locked && !phone && (
          <p className="cs-info" data-locked>
            <Icon name="lock" />
            <span>
              Your accounts have advanced protection. Your passkey opens them for {app}.
              {devices?.app && (
                <>
                  {' '}
                  <button type="button" className="lnk" disabled={busy} onClick={startPhone}>
                    Approve on your phone
                  </button>
                </>
              )}
              {unlockFailed && (
                <>
                  {' '}
                  Not on this device?{' '}
                  <button
                    type="button"
                    className="lnk"
                    disabled={busy}
                    onClick={() => decide(true, false)}
                  >
                    Connect without them
                  </button>
                </>
              )}
            </span>
          </p>
        )}
        <div className="cs-acts">
          <button type="button" className="b tint" disabled={busy} onClick={() => decide(false)}>
            Cancel
          </button>
          {!phone && (
            <button
              type="button"
              className="b primary"
              disabled={busy}
              onClick={() => decide(true)}
            >
              {asking.locked && <Icon name="key" />}{' '}
              {asking.locked ? 'Connect with passkey' : 'Connect'}
            </button>
          )}
        </div>
        <p className="cs-foot">
          Change what {app} can use, or disconnect it, any time under Agents.
        </p>
      </div>
    </SeaPage>
  );
}

/** This person's locked accounts' keys, opened on this device with its passkey. */
async function unlocked() {
  const { id } = await api<{ id: string }>('/v1/me', 'GET', undefined, { quiet: true });
  return accountKeys(id, await openRoot(id));
}

/** The phone this page is on, if any: its app opens the ask on a tap. */
function phonePlatform(): 'ios' | 'android' | null {
  const agent = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(agent)) return 'ios';
  if (/Android/.test(agent)) return 'android';
  return null;
}

/** "Ann Lee · ann@example.com", or the address alone when the name is none or the same. */
function signedInAs({ name, email }: Asking['signed_in']): string {
  const shown = name.trim();
  return shown && shown !== email ? `${shown} · ${email}` : email;
}
