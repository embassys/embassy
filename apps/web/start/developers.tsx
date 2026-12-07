/**
 * The developer portal (D208, D212, D221, D224, D232): every connector people
 * defined on a server whose custom connectors are On, for anyone signed in to
 * read, and a form to define your own: its name after your username, its
 * sign-in (OAuth 2 or an API key), the OpenAPI documents it calls and its rule
 * template. Saving checks it all and keeps it; its page then connects your
 * account as any connector is connected, which is what tries its sign-in.
 * Every call goes to `/v1/dev`, which checks who the developer is itself.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, APIError } from '../app/api';
import { useAction } from '../app/data';
import { day } from '../app/format';
import { Link, navigate } from '../app/router';
import { useSession } from '../app/session';
import {
  copyText,
  Dialog,
  Empty,
  FormError,
  Loading,
  Notice,
  Tile,
  useToast,
} from '../app/ui/bits';
import { Icon } from '../app/ui/icons';
import type { Load } from './context';
import { read, send } from './signin';

/** Where the open guide to writing a connector is: on this server, for anyone to read. */
export const GUIDE = '/developers/guide';

/** A connector in the portal's list. */
export interface DevListed {
  id: string;
  title: string;
  maker: { name: string; username: string | null };
  mine: boolean;
  live: string | null;
  updated_at: string;
  tool_count: number;
  /** Your own accounts of it (D236); an older server leaves them out. */
  accounts?: DevAccount[];
}

/** One of your accounts of a connector, as `/v1/connections` names it. */
export interface DevAccount {
  id: string;
  external_account_label: string;
  status: 'connected' | 'needs_reauth' | 'revoked' | (string & {});
}

/** How your account of a connector is, in the portal's words (D236). */
export function accountStatus(accounts: DevAccount[] = []): string {
  if (accounts.length === 0) return 'Not connected';
  if (accounts.some((a) => a.status === 'connected')) return 'Connected';
  if (accounts.some((a) => a.status === 'needs_reauth')) return 'Sign in again';
  return 'Disconnected';
}

/** A connector's page (`GET /v1/dev/connectors/:id`): what it is made of, for anyone to read. */
export interface DevConnector extends DevListed {
  served: boolean;
  suspended: { at: string; reason: string } | null;
  versions: { version: string; published_at: string }[];
  apis: {
    name: string;
    url: string | null;
    servers: string[];
    operations: string[];
    headers: Record<string, string>;
    read_only: string[];
  }[];
  sign_in:
    | {
        type: 'oauth2';
        authorize_url: string;
        token_url: string;
        scopes: string[];
        client_auth: 'basic' | 'body';
        identify: { call: string; subject: string; label: string };
      }
    | {
        type: 'api_key';
        label: string;
        help: string | null;
        send: { in: 'header' | 'query'; name: string; value: string };
        identify: { call: string; subject: string; label: string };
      }
    | null;
  redirect_uri: string;
  rules: string | null;
  file: string | null;
  tools: { action: string; title: string; effect: 'read' | 'write'; description: string }[];
  client_id?: string;
}

interface Problem {
  path: string;
  line?: number;
  message: string;
}

export const devQuery: Load<DevListed[]> = {
  queryKey: ['dev'],
  queryFn: () => read<DevListed[]>('/v1/dev/connectors'),
};

export const devConnectorQuery = (id: string): Load<DevConnector> => ({
  queryKey: ['dev', id],
  queryFn: () => read<DevConnector>(`/v1/dev/connectors/${encodeURIComponent(id)}`),
});

const connectorPath = (id: string) => `/app/developers/connectors/${encodeURIComponent(id)}`;

/** The rule template a new connector starts from: one read tool, over the API named `api`. */
export const TEMPLATE = `tools:
  - name: list_items
    title: List items
    description: Lists the items in the account, a page at a time.
    effect: read
    call: api.list_items # <api>.<operationId> in the API's document
    input:
      cursor: { type: string, maxLength: 200, optional: true, description: The next page }
    with: { cursor: input.cursor }
    items: response.items # where the records are in the answer
    page: { input: cursor, next: response.next_cursor }
    output:
      record:
        id: { type: string, maxLength: 64 }
        name: { type: string, maxLength: 500 }
      map: { id: item.id, name: item.name }
    release: ['true'] # checked on every record before it leaves
`;

/** The refusal's problems with the connector, when the server listed them. */
function problemsOf(error: unknown): Problem[] {
  if (!(error instanceof APIError)) return [];
  const problems = error.server.problems;
  return Array.isArray(problems) ? (problems as Problem[]) : [];
}

/** Why the portal is closed, when it is: the switch is not On. */
function Closed({ error }: { error: unknown }) {
  const off = error instanceof APIError && error.reason === 'custom_connectors_off';
  return (
    <div className="narrow wide admin adm2 dev">
      <Notice tone={off ? 'info' : 'error'}>
        {off
          ? 'This server’s admin has not turned custom connectors on.'
          : String((error as Error).message)}
      </Notice>
    </div>
  );
}

/** A titled part of a portal page, as the admin pages' are. */
function Part({
  title,
  children,
  label = title,
}: {
  title: string;
  children: ReactNode;
  label?: string;
}) {
  return (
    <section aria-label={label}>
      <div className="hsh">
        <h2>{title}</h2>
      </div>
      {children}
    </section>
  );
}

/** Text to copy, such as a redirect address, with its Copy button. */
function Copyable({ text, label }: { text: string; label: string }) {
  const toast = useToast();
  const box = useRef<HTMLElement>(null);
  return (
    <div className="dev-copy">
      <code ref={box} className="dev-code">
        {text}
      </code>
      <button
        type="button"
        className="b sm"
        onClick={async () =>
          toast(
            (await copyText(text, box.current))
              ? `${label} copied.`
              : 'Selected. Copy it with your keyboard.',
          )
        }
      >
        Copy
      </button>
    </div>
  );
}

/** The portal's first page: every connector defined here, and making a new one. */
export function DevelopersPage() {
  const { data, error } = useQuery(devQuery);
  if (error) return <Closed error={error} />;
  if (!data) return <Loading />;
  return (
    <div className="narrow wide admin adm2 dev">
      <header className="vh">
        <div>
          <h1>Custom connectors</h1>
          <p>
            Connect a service of your own: its sign-in, the APIs it calls and the tools your agents
            get. <a href={GUIDE}>How to write a connector</a>
          </p>
        </div>
        {data.length > 0 && <NewConnector />}
      </header>
      <Part title="Your connectors">
        {data.length === 0 ? (
          // The empty state every page has (D219): one icon in a soft well, the first step inside it.
          <Empty title="No connectors yet" icon="plug" action={<NewConnector />}>
            You have not defined a connector yet.
          </Empty>
        ) : (
          <div className="slist hcard" aria-label="Connectors">
            {data.map((one) => (
              <Link
                key={one.id}
                className="hrow"
                data-connector={one.id}
                to={connectorPath(one.id)}
              >
                <Tile icon="plug" className="lead soft" />
                <span className="t">
                  <span className="t1">
                    <b>{one.title}</b>
                  </span>
                  <span className="t2">
                    {one.id}
                    {one.tool_count
                      ? ` · ${one.tool_count} tool${one.tool_count === 1 ? '' : 's'}`
                      : ''}
                  </span>
                </span>
                {/* Every connector of yours stays here, disconnected or not, until you delete it (D236). */}
                <span className="ypill line" data-connector-status>
                  {accountStatus(one.accounts)}
                </span>
                <Icon name="chevron" className="hchev" />
              </Link>
            ))}
          </div>
        )}
        <p className="note adm-note">
          Only you see the connectors you define here, and only you connect them and use them from
          your agents. One you disconnect stays here, to connect again, until you delete it.
        </p>
      </Part>
    </div>
  );
}

/** Making a new connector: beside the title, or inside the empty list. */
function NewConnector() {
  return (
    <Link className="b primary" to="/app/developers/new">
      <Icon name="plus" />
      New connector
    </Link>
  );
}

/** One of your connectors: its sign-in, APIs, tools and rule template, to edit and connect. */
export function DevConnectorPage({ id }: { id: string }) {
  const { data, error, refetch } = useQuery(devConnectorQuery(id));
  // Just saved: read once the page is in the browser.
  const [saved, setSaved] = useState(false);
  useEffect(() => setSaved(new URLSearchParams(location.search).has('saved')), []);
  const connect = useAction(async () => {
    const { authorization_url } = await send<{ authorization_url: string }>(
      `/v1/connections/${encodeURIComponent(id)}/start`,
      {},
    );
    location.assign(authorization_url);
  });
  if (error) return <Closed error={error} />;
  if (!data) return <Loading />;
  const auth = data.sign_in;
  return (
    <div className="narrow wide admin adm2 dev">
      <Link className="back-lnk" to="/app/developers">
        <Icon name="back" />
        Custom connectors
      </Link>
      <header className="vh">
        <div>
          <h1>{data.title}</h1>
          <p>
            <code>{data.id}</code> · by {data.mine ? 'you' : data.maker.name}
            {data.live ? ` · version ${data.live}` : ''}
            {data.versions.length ? `, saved ${day(data.versions.at(-1)!.published_at)}` : ''}
          </p>
        </div>
        {data.mine && data.rules !== null && (
          <Link className="b" to={`${connectorPath(data.id)}/edit`}>
            <Icon name="pen" />
            Edit
          </Link>
        )}
      </header>
      {saved && data.mine && (
        <Notice tone="info">
          {auth?.type === 'api_key'
            ? 'Saved. Connect your account with its key below to try it and use it from your agents.'
            : 'Saved. Connect your account below to try its sign-in and use it from your agents.'}
        </Notice>
      )}
      {data.suspended && (
        <Notice tone="error">
          Suspended: {data.suspended.reason.replace(/\.+$/, '')}. Nothing of it is served.
        </Notice>
      )}
      {data.mine && data.served && auth && (
        <YourAccount
          one={data}
          connect={() => void connect.run()}
          connecting={connect.busy}
          error={connect.error}
          changed={() => void refetch()}
        />
      )}
      {auth?.type === 'api_key' && (
        <Part title="Sign-in: API key" label="Sign-in">
          <dl className="pane dev-facts">
            <dt>The key</dt>
            <dd>{auth.label}</dd>
            {auth.help && (
              <>
                <dt>How to make one</dt>
                <dd>{auth.help}</dd>
              </>
            )}
            <dt>Sent as</dt>
            <dd>
              {auth.send.in === 'header' ? 'The header' : 'The query parameter'}{' '}
              <code>{auth.send.name}</code>, its value <code>{auth.send.value}</code>
            </dd>
            <dt>Who the account is</dt>
            <dd>
              <code>{auth.identify.call}</code>, its ID <code>{auth.identify.subject}</code> and its
              name <code>{auth.identify.label}</code>
            </dd>
          </dl>
        </Part>
      )}
      {auth?.type === 'oauth2' && (
        <Part title="Sign-in: OAuth 2" label="Sign-in">
          <dl className="pane dev-facts">
            <dt>Authorize address</dt>
            <dd>
              <code>{auth.authorize_url}</code>
            </dd>
            <dt>Token address</dt>
            <dd>
              <code>{auth.token_url}</code>
            </dd>
            <dt>Scopes</dt>
            <dd>{auth.scopes.length ? auth.scopes.join(' ') : 'None'}</dd>
            <dt>Who the account is</dt>
            <dd>
              <code>{auth.identify.call}</code>, its ID <code>{auth.identify.subject}</code> and its
              name <code>{auth.identify.label}</code>
            </dd>
            {data.mine && (
              <>
                <dt>Redirect address</dt>
                <dd>
                  <Copyable text={data.redirect_uri} label="Redirect address" />
                </dd>
                {data.client_id && (
                  <>
                    <dt>Client ID</dt>
                    <dd>
                      <code>{data.client_id}</code>
                    </dd>
                  </>
                )}
              </>
            )}
          </dl>
        </Part>
      )}
      <Part title="APIs">
        <div className="slist hcard">
          {data.apis.map((one) => (
            <div className="hrow dev-static" key={one.name}>
              <Tile icon="globe" className="lead soft" />
              <span className="t">
                <span className="t1">
                  <b>{one.name}</b>
                </span>
                <span className="t2 dev-wrap">
                  {one.servers.join(', ') || 'No server'} · {one.operations.length} operation
                  {one.operations.length === 1 ? '' : 's'}
                  {one.url ? ` · ${one.url}` : ' · document pasted'}
                  {Object.entries(one.headers).map(([name, value]) => (
                    <span key={name}>
                      {' · sends '}
                      <code>
                        {name}: {value}
                      </code>
                    </span>
                  ))}
                  {one.read_only.length > 0 && (
                    <span>
                      {' · only reads: '}
                      <code>{one.read_only.join(', ')}</code>
                    </span>
                  )}
                </span>
              </span>
            </div>
          ))}
        </div>
      </Part>
      {data.tools.length > 0 && (
        <Part title="Tools">
          <div className="slist hcard">
            {data.tools.map((tool) => (
              <div className="hrow dev-static" key={tool.action}>
                <Tile icon={tool.effect === 'write' ? 'pen' : 'eye'} className="lead soft" />
                <span className="t">
                  <span className="t1">
                    <b>{tool.title}</b>
                  </span>
                  <span className="t2 dev-wrap">
                    <code>{tool.action}</code> · {tool.description}
                  </span>
                </span>
                <span className="ypill line">{tool.effect === 'write' ? 'Writes' : 'Reads'}</span>
              </div>
            ))}
          </div>
          {data.mine && (
            <p className="note adm-note">
              Your agents find these with find_actions and run them with run_action.
            </p>
          )}
        </Part>
      )}
      <Part title={data.rules !== null ? 'Rule template' : 'Connector file'}>
        <pre className="pane dev-code dev-block">{data.rules ?? data.file}</pre>
        <p className="note adm-note">
          <a href={GUIDE}>How to write the rule template</a>
        </p>
      </Part>
      {data.mine && <DeleteConnector id={data.id} />}
    </div>
  );
}

/**
 * Your account of your connector (D236): each one with how it is, Disconnect
 * for one connected, and Connect again (or Connect your account, the first
 * time) when none is; an API key connector takes its key here.
 */
function YourAccount({
  one,
  connect,
  connecting,
  error,
  changed,
}: {
  one: DevConnector;
  connect: () => void;
  connecting: boolean;
  error: string;
  changed: () => void;
}) {
  const toast = useToast();
  const accounts = one.accounts ?? [];
  const live = accounts.some((a) => a.status === 'connected');
  const [leaving, setLeaving] = useState<DevAccount | null>(null);
  const disconnect = useAction(async () => {
    await api(`/v1/connections/${encodeURIComponent(leaving!.id)}`, 'DELETE');
    setLeaving(null);
    toast('Disconnected. It stays here, to connect again.');
    changed();
  });
  const auth = one.sign_in!;
  const verb = accounts.length ? 'Connect again' : 'Connect your account';
  return (
    <section aria-label="Your account" data-dev-account>
      <div className="slist hcard">
        {accounts.map((account, i) => (
          <div className="hrow dev-static" key={account.id} data-dev-account-row={account.id}>
            <Tile icon="person" className="lead soft" />
            <span className="t">
              <span className="t1">
                <b>{account.external_account_label}</b>
              </span>
              <span className="t2">{accountStatus([account])}</span>
            </span>
            {account.status === 'connected' ? (
              <button
                type="button"
                className="b sm"
                data-dev-disconnect
                onClick={() => setLeaving(account)}
              >
                Disconnect
              </button>
            ) : (
              // Signing in again: the provider's sign-in, once, on the first of them.
              !live &&
              auth.type === 'oauth2' &&
              i === 0 && (
                <button
                  type="button"
                  className="b sm primary"
                  disabled={connecting}
                  onClick={connect}
                >
                  Connect again
                </button>
              )
            )}
          </div>
        ))}
        {accounts.length === 0 && auth.type === 'oauth2' && (
          <div className="hrow dev-static">
            <Tile icon="person" className="lead soft" />
            <span className="t">
              <span className="t1">
                <b>Your account</b>
              </span>
              <span className="t2 dev-wrap">
                Connect your own {one.title} account, and your agents find its tools.
              </span>
            </span>
            <button type="button" className="b sm primary" disabled={connecting} onClick={connect}>
              Connect your account
            </button>
          </div>
        )}
      </div>
      <FormError error={error} />
      {!live && auth.type === 'api_key' && (
        <KeyAccount
          id={one.id}
          title={one.title}
          label={auth.label}
          help={auth.help}
          verb={verb}
          done={changed}
        />
      )}
      <Dialog
        title={leaving ? `Disconnect ${leaving.external_account_label}?` : ''}
        open={!!leaving}
        onClose={() => setLeaving(null)}
      >
        <div className="form">
          <p>
            Access stops straight away. The connector stays in Custom connectors, and your
            permissions resume if you connect the same account again.
          </p>
          <FormError error={disconnect.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={() => setLeaving(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="b sm danger"
              disabled={disconnect.busy}
              onClick={() => void disconnect.run()}
            >
              Disconnect
            </button>
          </div>
        </div>
      </Dialog>
    </section>
  );
}

/** At the foot of your connector's page: deleting it, its accounts with it (D236). */
function DeleteConnector({ id }: { id: string }) {
  const toast = useToast();
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const remove = useAction(async () => {
    await api(`/v1/dev/connectors/${encodeURIComponent(id)}`, 'DELETE');
    await queries.invalidateQueries({ queryKey: ['dev'] });
    toast('Connector deleted.');
    navigate('/app/developers');
  });
  return (
    <Part title="Delete connector">
      <div className="acts-row">
        <button
          type="button"
          className="b sm danger"
          data-dev-delete
          onClick={() => setAsking(true)}
        >
          Delete connector
        </button>
      </div>
      <p className="note adm-note">
        Its account is removed from this server and any access through it ends. Its name is free
        again.
      </p>
      <Dialog title={`Delete ${id}?`} open={asking} onClose={() => setAsking(false)}>
        <div className="form">
          <p>
            Its account is removed from this server and any access through it ends. This can’t be
            undone.
          </p>
          <FormError error={remove.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="b sm danger"
              disabled={remove.busy}
              onClick={() => void remove.run()}
            >
              Delete connector
            </button>
          </div>
        </div>
      </Dialog>
    </Part>
  );
}

/** Connecting your own account of an API key connector: the key, which the server tries and seals. */
function KeyAccount({
  id,
  title,
  label,
  help,
  verb = 'Connect your account',
  done: finished,
}: {
  id: string;
  title: string;
  label: string;
  help: string | null;
  verb?: string;
  done?: () => void;
}) {
  const toast = useToast();
  const [key, setKey] = useState('');
  const connect = useAction(async () => {
    const done = await send<{ label: string }>('/v1/connections/key', { connector: id, key });
    setKey('');
    toast(`Connected ${done.label}.`);
    finished?.();
  });
  return (
    <section aria-label="Your account">
      <form
        className="pane form account"
        onSubmit={(event) => {
          event.preventDefault();
          void connect.run();
        }}
      >
        <label className="fld">
          <span>
            Connect your own {title} account with its {label}
          </span>
          <input
            name="key"
            type="password"
            autoComplete="off"
            required
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        {help && <p className="note">{help}</p>}
        <FormError error={connect.error} />
        <div className="acts-row">
          <button type="submit" className="b sm primary" disabled={connect.busy}>
            {verb}
          </button>
        </div>
      </form>
    </section>
  );
}

/** The editor's fields, as a form keeps them and saving sends them. */
interface Fields {
  name: string;
  title: string;
  /** Each API: its document, the headers its every call sends (`Name: value` a line), and its POSTs that only read. */
  apis: { name: string; url: string; text: string; headers: string; read_only: string }[];
  sign_in: 'oauth2' | 'api_key';
  authorize_url: string;
  token_url: string;
  scopes: string;
  client_auth: 'basic' | 'body';
  client_id: string;
  client_secret: string;
  identify_call: string;
  identify_subject: string;
  identify_label: string;
  key_label: string;
  key_help: string;
  key_in: 'header' | 'query';
  key_name: string;
  key_value: string;
  rules: string;
}

const NO_API = { name: '', url: '', text: '', headers: '', read_only: '' };

const EMPTY: Fields = {
  name: '',
  title: '',
  apis: [{ ...NO_API, name: 'api' }],
  sign_in: 'oauth2',
  authorize_url: '',
  token_url: '',
  scopes: '',
  client_auth: 'basic',
  client_id: '',
  client_secret: '',
  identify_call: 'api.get_me',
  identify_subject: 'response.id',
  identify_label: 'response.email',
  key_label: '',
  key_help: '',
  key_in: 'header',
  key_name: 'Authorization',
  key_value: "'Bearer ' + key",
  rules: TEMPLATE,
};

/** A connector's fields, from its page, to edit it. */
function fieldsOf(one: DevConnector): Fields {
  const auth = one.sign_in?.type === 'oauth2' ? one.sign_in : null;
  const keyed = one.sign_in?.type === 'api_key' ? one.sign_in : null;
  const identify = (auth ?? keyed)?.identify;
  return {
    name: one.id.slice(one.id.indexOf('/') + 1),
    title: one.title,
    apis: one.apis.map((a) => ({
      name: a.name,
      url: a.url ?? '',
      text: '',
      headers: Object.entries(a.headers)
        .map(([name, value]) => `${name}: ${value}`)
        .join('\n'),
      read_only: a.read_only.join(' '),
    })),
    sign_in: keyed ? 'api_key' : 'oauth2',
    authorize_url: auth?.authorize_url ?? '',
    token_url: auth?.token_url ?? '',
    scopes: auth?.scopes.join(' ') ?? '',
    client_auth: auth?.client_auth ?? 'basic',
    client_id: one.client_id ?? '',
    client_secret: '',
    identify_call: identify?.call ?? '',
    identify_subject: identify?.subject ?? '',
    identify_label: identify?.label ?? '',
    key_label: keyed?.label ?? '',
    key_help: keyed?.help ?? '',
    key_in: keyed?.send.in ?? 'header',
    key_name: keyed?.send.name ?? 'Authorization',
    key_value: keyed?.send.value ?? "'Bearer ' + key",
    rules: one.rules ?? TEMPLATE,
  };
}

/** The origin of one of this server's addresses, or nothing for an address that is none. */
function originOf(url: string | null | undefined): string {
  try {
    return new URL(url ?? '').origin;
  } catch {
    return '';
  }
}

/** The field a problem is about, as the form names it. */
function fieldOf(path: string, apis: Fields['apis']): string {
  if (path.startsWith('/rules')) return 'Rule template';
  if (path === '/name' || path === '/version') return 'Name';
  if (path === '/title') return 'Title';
  const api = /^\/apis\/(\d+)/.exec(path);
  if (api) return `API ${apis[Number(api[1])]?.name || Number(api[1]) + 1}`;
  if (path.startsWith('/auth/identify')) return 'Who the account is';
  if (path.startsWith('/auth/authorizeUrl')) return 'Authorize address';
  if (path.startsWith('/auth/tokenUrl')) return 'Token address';
  if (path.startsWith('/auth/scopes')) return 'Scopes';
  if (path.startsWith('/auth/clientSecret')) return 'Client secret';
  if (path.startsWith('/auth/send')) return 'How the key is sent';
  if (path.startsWith('/auth/label') || path.startsWith('/auth/help')) return 'The key';
  if (path.startsWith('/auth')) return 'Sign-in';
  return 'Connector';
}

function Problems({ problems, apis }: { problems: Problem[]; apis: Fields['apis'] }) {
  if (!problems.length) return null;
  return (
    <div className="notice error" role="alert">
      <ul className="dev-problems">
        {problems.map((p, i) => (
          <li key={i}>
            <b>{fieldOf(p.path, apis)}</b>
            {p.line ? `, line ${p.line}` : ''}: {p.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Making a new connector, or editing one of yours (`id`). */
export function DevEditorPage({ id }: { id?: string }) {
  const { data, error } = useQuery({ ...devConnectorQuery(id ?? ''), enabled: !!id });
  if (id && error) return <Closed error={error} />;
  if (id && !data) return <Loading />;
  if (data && !data.mine)
    return (
      <div className="narrow wide admin adm2 dev">
        <Notice tone="error">Only its maker edits a connector.</Notice>
      </div>
    );
  return <Editor id={id} start={data ? fieldsOf(data) : EMPTY} />;
}

function Editor({ id, start }: { id?: string; start: Fields }) {
  const { state } = useSession();
  const handle = state.status === 'ready' ? state.me.handle : '';
  // This server's address, as the provider is sent back to it.
  const origin =
    state.status === 'ready' ? originOf(state.setup.callback_url || state.setup.mcp_url) : '';
  const [fields, setFields] = useState<Fields>(start);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [checked, setChecked] = useState('');
  const set = <K extends keyof Fields>(key: K, value: Fields[K]) =>
    setFields((now) => ({ ...now, [key]: value }));
  const setApi = (at: number, change: Partial<Fields['apis'][number]>) =>
    setFields((now) => ({
      ...now,
      apis: now.apis.map((one, i) => (i === at ? { ...one, ...change } : one)),
    }));
  const connectorId = id ?? `@${handle}/${fields.name || '…'}`;
  const keyed = fields.sign_in === 'api_key';
  const body = () => {
    const identify = {
      call: fields.identify_call,
      subject: fields.identify_subject,
      label: fields.identify_label,
    };
    return {
      ...(id ? { id } : {}),
      name: fields.name,
      title: fields.title,
      apis: fields.apis,
      sign_in: fields.sign_in,
      ...(keyed
        ? {
            api_key: {
              label: fields.key_label,
              help: fields.key_help,
              in: fields.key_in,
              name: fields.key_name,
              value: fields.key_value,
              identify,
            },
          }
        : {
            oauth: {
              authorize_url: fields.authorize_url,
              token_url: fields.token_url,
              scopes: fields.scopes,
              client_auth: fields.client_auth,
              client_id: fields.client_id,
              client_secret: fields.client_secret,
              identify,
            },
          }),
      rules: fields.rules,
    };
  };
  const act = useAction(async (path: '/v1/dev/form/check' | '/v1/dev/form/save') => {
    setProblems([]);
    setChecked('');
    try {
      if (path === '/v1/dev/form/check') {
        const done = await send<{ id: string; version: string; tools: unknown[] }>(path, body());
        setChecked(
          `${done.id} ${done.version} is ready: ${done.tools.length} tool${done.tools.length === 1 ? '' : 's'}.`,
        );
        return;
      }
      // Kept at once (D232); its page connects your account, which tries its sign-in.
      const done = await send<{ id: string }>(path, body());
      location.assign(`${connectorPath(done.id)}?saved=1`);
    } catch (failure) {
      setProblems(problemsOf(failure));
      throw failure;
    }
  });
  if (!handle && !id)
    return (
      <div className="narrow wide admin adm2 dev">
        <Notice tone="warn">
          Choose a username on <Link to="/app/account">Your account</Link> first: your connectors
          are named after it.
        </Notice>
      </div>
    );
  return (
    <form
      className="narrow wide admin adm2 dev"
      aria-label={id ? `Edit ${start.title}` : 'New connector'}
      onSubmit={(event) => {
        event.preventDefault();
        void act.run('/v1/dev/form/save');
      }}
    >
      <Link className="back-lnk" to={id ? connectorPath(id) : '/app/developers'}>
        <Icon name="back" />
        {id ? start.title : 'Custom connectors'}
      </Link>
      <header className="vh">
        <div>
          <h1>{id ? `Edit ${start.title}` : 'New connector'}</h1>
          <p>
            Saving checks its name, APIs and rule template. You then connect your account as you
            connect any other.{' '}
            <a href={GUIDE} target="_blank" rel="noreferrer">
              How to write a connector
            </a>
          </p>
        </div>
      </header>

      <Part title="Name">
        <div className="pane form account">
          <label className="fld">
            <span>Its name, after your username</span>
            {id ? (
              <input value={id} readOnly />
            ) : (
              <span className="dev-name">
                <span className="dev-prefix">@{handle}/</span>
                <input
                  name="name"
                  required
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="tasks"
                  value={fields.name}
                  onChange={(e) => set('name', e.target.value.toLowerCase())}
                />
              </span>
            )}
          </label>
          {!id && (
            <p className="note">
              Lowercase letters, digits and hyphens. Not one of this server’s own services, such as
              gmail. It cannot be changed later.
            </p>
          )}
          <label className="fld">
            <span>Title, as people see it</span>
            <input
              name="title"
              required
              maxLength={60}
              placeholder="Acme Tasks"
              value={fields.title}
              onChange={(e) => set('title', e.target.value)}
            />
          </label>
        </div>
      </Part>

      <Part title="Sign-in" label="Sign-in">
        <div className="pane form account">
          <label className="fld">
            <span>How accounts sign in</span>
            <select
              name="sign_in"
              value={fields.sign_in}
              onChange={(e) => set('sign_in', e.target.value as Fields['sign_in'])}
            >
              <option value="oauth2">OAuth 2: the provider’s own sign-in page</option>
              <option value="api_key">
                API key: a key or token its owner makes at the provider
              </option>
            </select>
          </label>
          {keyed ? (
            <>
              <label className="fld">
                <span>What the key is called</span>
                <input
                  name="key_label"
                  required
                  maxLength={60}
                  placeholder="Acme API token"
                  value={fields.key_label}
                  onChange={(e) => set('key_label', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>How to make one, shown where its owner types it</span>
                <input
                  name="key_help"
                  maxLength={500}
                  placeholder="In Acme: Settings, API tokens, New token"
                  value={fields.key_help}
                  onChange={(e) => set('key_help', e.target.value)}
                />
              </label>
              <div className="dev-three">
                <label className="fld">
                  <span>Sent in</span>
                  <select
                    name="key_in"
                    value={fields.key_in}
                    onChange={(e) => set('key_in', e.target.value as Fields['key_in'])}
                  >
                    <option value="header">A header</option>
                    <option value="query">The query</option>
                  </select>
                </label>
                <label className="fld">
                  <span>{fields.key_in === 'header' ? 'Header' : 'Parameter'}</span>
                  <input
                    name="key_name"
                    required
                    spellCheck={false}
                    placeholder="Authorization"
                    value={fields.key_name}
                    onChange={(e) => set('key_name', e.target.value)}
                  />
                </label>
                <label className="fld">
                  <span>Its value</span>
                  <input
                    name="key_value"
                    required
                    spellCheck={false}
                    placeholder="'Bearer ' + key"
                    value={fields.key_value}
                    onChange={(e) => set('key_value', e.target.value)}
                  />
                </label>
              </div>
            </>
          ) : (
            <>
              <div className="fld">
                <span>Redirect address: register it with the provider’s app</span>
                {id || fields.name ? (
                  <Copyable
                    text={`${origin}/v1/connections/${encodeURIComponent(connectorId)}/callback`}
                    label="Redirect address"
                  />
                ) : (
                  <p className="note">Shown once you name the connector.</p>
                )}
              </div>
              <label className="fld">
                <span>Authorize address</span>
                <input
                  name="authorize_url"
                  type="url"
                  required
                  placeholder="https://acme.example/oauth/authorize"
                  value={fields.authorize_url}
                  onChange={(e) => set('authorize_url', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>Token address</span>
                <input
                  name="token_url"
                  type="url"
                  required
                  placeholder="https://api.acme.example/oauth/token"
                  value={fields.token_url}
                  onChange={(e) => set('token_url', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>Scopes, separated by spaces</span>
                <input
                  name="scopes"
                  placeholder="tasks.read tasks.write"
                  value={fields.scopes}
                  onChange={(e) => set('scopes', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>Client authentication</span>
                <select
                  name="client_auth"
                  value={fields.client_auth}
                  onChange={(e) => set('client_auth', e.target.value as Fields['client_auth'])}
                >
                  <option value="basic">HTTP Basic (most providers)</option>
                  <option value="body">In the form’s body</option>
                </select>
              </label>
              <label className="fld">
                <span>Client ID</span>
                <input
                  name="client_id"
                  required
                  autoComplete="off"
                  value={fields.client_id}
                  onChange={(e) => set('client_id', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>Client secret</span>
                <input
                  name="client_secret"
                  type="password"
                  autoComplete="off"
                  required={!id}
                  placeholder={id ? 'Saved; leave empty to keep it' : ''}
                  value={fields.client_secret}
                  onChange={(e) => set('client_secret', e.target.value)}
                />
              </label>
            </>
          )}
          <fieldset className="fld">
            <legend>
              Who the account is: one call, and where its ID and name are in the answer
            </legend>
            <div className="dev-three">
              <label className="fld">
                <span>Call</span>
                <input
                  name="identify_call"
                  required
                  spellCheck={false}
                  placeholder="api.get_me"
                  value={fields.identify_call}
                  onChange={(e) => set('identify_call', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>ID</span>
                <input
                  name="identify_subject"
                  required
                  spellCheck={false}
                  placeholder="response.id"
                  value={fields.identify_subject}
                  onChange={(e) => set('identify_subject', e.target.value)}
                />
              </label>
              <label className="fld">
                <span>Name</span>
                <input
                  name="identify_label"
                  required
                  spellCheck={false}
                  placeholder="response.email"
                  value={fields.identify_label}
                  onChange={(e) => set('identify_label', e.target.value)}
                />
              </label>
            </div>
          </fieldset>
        </div>
      </Part>

      <Part title="APIs">
        <p className="note adm-note dev-lede">
          Each API is an OpenAPI 3 document. Its tools call it as{' '}
          <code>&lt;name&gt;.&lt;operationId&gt;</code>, and only the operations they call are kept.
        </p>
        {fields.apis.map((one, at) => (
          <div className="pane form account dev-api" key={at} aria-label={`API ${at + 1}`}>
            <div className="dev-api-h">
              <label className="fld">
                <span>Name</span>
                <input
                  name={`api_name_${at}`}
                  required
                  spellCheck={false}
                  value={one.name}
                  onChange={(e) => setApi(at, { name: e.target.value })}
                />
              </label>
              {fields.apis.length > 1 && (
                <button
                  type="button"
                  className="lnk danger"
                  onClick={() =>
                    set(
                      'apis',
                      fields.apis.filter((_, i) => i !== at),
                    )
                  }
                >
                  Remove
                </button>
              )}
            </div>
            <label className="fld">
              <span>Its document’s https address</span>
              <input
                name={`api_url_${at}`}
                type="url"
                placeholder={
                  id && !one.text
                    ? 'Leave empty to keep the saved document'
                    : 'https://api.acme.example/openapi.json'
                }
                value={one.url}
                onChange={(e) => setApi(at, { url: e.target.value })}
              />
            </label>
            <details open={!!one.text}>
              <summary>Or paste the document</summary>
              <label className="fld">
                <span>The document (JSON or YAML)</span>
                <textarea
                  wrap="off"
                  name={`api_text_${at}`}
                  rows={6}
                  spellCheck={false}
                  className="dev-code"
                  value={one.text}
                  onChange={(e) => setApi(at, { text: e.target.value })}
                />
              </label>
            </details>
            <details open={!!(one.headers || one.read_only)}>
              <summary>Headers and operations that only read</summary>
              <label className="fld">
                <span>Headers every call sends, one Name: value a line</span>
                <textarea
                  wrap="off"
                  name={`api_headers_${at}`}
                  rows={2}
                  spellCheck={false}
                  className="dev-code"
                  placeholder="Notion-Version: 2022-06-28"
                  value={one.headers}
                  onChange={(e) => setApi(at, { headers: e.target.value })}
                />
              </label>
              <label className="fld">
                <span>Operations that only read though they are no GET, such as a search</span>
                <input
                  name={`api_read_only_${at}`}
                  spellCheck={false}
                  placeholder="search"
                  value={one.read_only}
                  onChange={(e) => setApi(at, { read_only: e.target.value })}
                />
              </label>
            </details>
          </div>
        ))}
        {fields.apis.length < 5 && (
          <button
            type="button"
            className="b sm dev-add"
            onClick={() => set('apis', [...fields.apis, NO_API])}
          >
            <Icon name="plus" />
            Add an API
          </button>
        )}
      </Part>

      <Part title="Rule template">
        <p className="note adm-note dev-lede">
          The tools your agents get: each makes one call, with its inputs, where its records are in
          the answer, and the checks every record passes before it leaves.{' '}
          <a href={GUIDE} target="_blank" rel="noreferrer">
            How to write the rule template
          </a>
        </p>
        <div className="pane form account">
          <label className="fld">
            <span>Rule template (YAML)</span>
            <textarea
              wrap="off"
              name="rules"
              rows={22}
              required
              spellCheck={false}
              className="dev-code"
              value={fields.rules}
              onChange={(e) => set('rules', e.target.value)}
            />
          </label>
        </div>
      </Part>

      <section aria-label="Save" className="dev-save">
        <Problems problems={problems} apis={fields.apis} />
        {checked && <Notice tone="info">{checked}</Notice>}
        {!problems.length && <FormError error={act.error} />}
        <div className="acts-row">
          <button type="submit" className="b primary" disabled={act.busy}>
            Save
          </button>
          <button
            type="button"
            className="b"
            disabled={act.busy}
            onClick={() => void act.run('/v1/dev/form/check')}
          >
            Check
          </button>
        </div>
        <p className="note adm-note">
          {keyed
            ? 'Once it is saved, connect your account with a key on its page: that tries the key.'
            : 'Once it is saved, connect your account on its page: that tries the sign-in with the client above.'}
        </p>
      </section>
    </form>
  );
}
