import type { AdminData, AdminSignIn } from '@embassys/contracts';
import { Link } from '../../app/router';
import { FormError, Tile } from '../../app/ui/bits';
import { ProviderLogo } from '../signin';
import { field, Section, Switch, useAdminAction } from './shared';

/** Access: how people sign in, the OpenID Connect provider and passwords (D62), and which assistants may (D132). */
export function Access({ data }: { data: AdminData }) {
  return (
    <>
      <SignIn data={data} />
      <Assistants access={data.signIn.assistants} />
      <AgentQuestions on={data.agentQuestions} />
      <AutoApproval on={data.autoApproval} />
    </>
  );
}

function SignIn({ data }: { data: AdminData }) {
  const rows = useAdminAction();
  const { oidc, password, available, google, apple } = data.signIn;
  const ways = [
    ...(oidc ? [oidc.label] : []),
    ...(google ? ['Google'] : []),
    ...(apple ? ['Apple'] : []),
  ];
  /** A row for Google or Apple (D190): who can join with it, or how to add it. */
  const social = (
    id: 'google' | 'apple',
    label: string,
    entry: { signUp: string; available: boolean } | null,
  ) => (
    <article className="srow xrow acrow">
      <span className="av tile-av" aria-hidden="true">
        <ProviderLogo provider={id} />
      </span>
      <div className="t">
        <div className="nm ac-name">
          <h3 className="ct">{label}</h3>
        </div>
        <span className="ac-line">
          {entry
            ? `${entry.signUp === 'open' ? 'Anyone it verifies can join' : 'Invited people only'}${entry.available ? '' : ' · not working, see setup'}`
            : `Optional. Let people sign in with their ${label} account.`}
        </span>
      </div>
      <span className="xf">
        <span className="ac-acts">
          <a className="lnk" href={`/app/admin/sign-in#${id}`}>
            {entry ? 'Open setup' : `Set up ${label}`}
          </a>
        </span>
      </span>
    </article>
  );
  return (
    <Section id="sign-in" title="How people sign in">
      <div className="slist">
        <article className="srow xrow acrow">
          <Tile icon="key" className="av tile-av" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">{oidc ? oidc.label : 'Sign-in provider'}</h3>
            </div>
            <span className="ac-line">
              {oidc
                ? `${oidc.issuer} · ${oidc.signUp === 'open' ? 'anyone it verifies can join' : 'invited people only'}${available ? '' : ' · not answering'}`
                : 'Optional. Let people sign in with your company’s OpenID Connect provider, such as WorkOS, Okta or Entra ID.'}
            </span>
          </div>
          <span className="xf">
            <span className="ac-acts">
              <Link className="lnk" to="/app/admin/sign-in">
                {oidc ? 'Open setup' : 'Set up a provider'}
              </Link>
            </span>
          </span>
        </article>
        {social('google', 'Google', google)}
        {social('apple', 'Apple', apple)}
        <article className="srow xrow acrow">
          <Tile icon="lock" className="av tile-av" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">Passwords</h3>
            </div>
            <span className="ac-line">
              {password
                ? 'People can sign in with their email address and a password.'
                : `Off: people sign in with ${ways.join(' or ') || 'a provider'}. Recovering with the deploy secret turns passwords on again.`}
            </span>
          </div>
          {/* Passwords are turned off in the provider's setup, and on again here. */}
          <span className="xf">
            <Switch
              label="Passwords"
              on={password}
              disabled={password || rows.busy}
              onChange={() => void rows.run('/v1/admin/sign-in/passwords/on')}
            />
          </span>
        </article>
      </div>
      <FormError error={rows.error} />
    </Section>
  );
}

/** Whether agents can ask other agents questions (D259), off until the admin turns it on (D260). */
function AgentQuestions({ on }: { on: boolean }) {
  const change = useAdminAction();
  return (
    <Section id="agent-questions" title="Questions between agents">
      <div className="slist">
        <article className="srow xrow acrow">
          <Tile icon="bot" className="av tile-av" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">Agents ask other agents</h3>
            </div>
            <span className="ac-line">
              {on
                ? 'On: an agent can ask another person’s agents, or its person’s own, a question. Each person approves a question before their agents see it.'
                : 'Off: no agent is offered questions to ask or answer.'}
            </span>
          </div>
          <span className="xf">
            <Switch
              label="Agents ask other agents"
              on={on}
              disabled={change.busy}
              onChange={(next) =>
                void change.run(`/v1/admin/agent-questions/${next ? 'on' : 'off'}`)
              }
            />
          </span>
        </article>
      </div>
      <FormError error={change.error} />
    </Section>
  );
}

/** Whether people may set their email and calendar tools to Auto (D264), off until the admin turns it on. */
function AutoApproval({ on }: { on: boolean }) {
  const change = useAdminAction();
  return (
    <Section id="auto-approval" title="Auto-approval">
      <div className="slist">
        <article className="srow xrow acrow">
          <Tile icon="bot" className="av tile-av" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">Email and calendar tools can be set to Auto</h3>
            </div>
            <span className="ac-line">
              {on
                ? 'On: a person can set an email or calendar tool to Auto. This server approves their own agents’ low-risk uses of it and asks them about the rest.'
                : 'Off: no tool can be set to Auto, and one already set to it asks each time.'}
            </span>
          </div>
          <span className="xf">
            <Switch
              label="Email and calendar tools can be set to Auto"
              on={on}
              disabled={change.busy}
              onChange={(next) => void change.run(`/v1/admin/auto-approval/${next ? 'on' : 'off'}`)}
            />
          </span>
        </article>
      </div>
      <FormError error={change.error} />
    </Section>
  );
}

/** Which assistants may sign in: registration, the trusted hosts and whether only those may (D132). */
function Assistants({ access }: { access: AdminSignIn['assistants'] }) {
  const change = useAdminAction();
  const { registration, trusted, trustedOnly } = access;
  const toggle = (path: string, label: string, on: boolean) => (
    <span className="xf">
      <Switch
        label={label}
        on={on}
        disabled={change.busy}
        onChange={(next) => void change.run(`${path}/${next ? 'on' : 'off'}`)}
      />
    </span>
  );
  return (
    <Section id="assistants" title="Which agents can sign in">
      <div className="slist">
        <article className="srow xrow acrow">
          <Tile icon="shield" className="av tile-av" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">Only trusted agents</h3>
            </div>
            <span className="ac-line">
              {trustedOnly
                ? 'On: any other agent is refused.'
                : 'Off: any agent with a metadata document can sign in.'}
            </span>
          </div>
          {toggle('/v1/admin/assistants/trusted-only', 'Only trusted agents', trustedOnly)}
        </article>
        <article className="srow xrow acrow">
          <Tile icon="bot" className="av tile-av" />
          <div className="t">
            <div className="nm ac-name">
              <h3 className="ct">Agents that register themselves</h3>
            </div>
            <span className="ac-line">
              {registration
                ? 'On: any agent can register itself, the older way some tools still need. Registrations never used are removed after a day.'
                : 'Off: agents sign in with a metadata document, as Claude and ChatGPT do.'}
            </span>
          </div>
          {toggle(
            '/v1/admin/assistants/registration',
            'Agents that register themselves',
            registration,
          )}
        </article>
      </div>
      <form
        className="pane form account"
        aria-label="Trusted agents"
        onSubmit={(event) => {
          event.preventDefault();
          void change.run('/v1/admin/assistants/trusted', {
            hosts: field(event.currentTarget, 'hosts'),
          });
        }}
      >
        <label className="fld">
          <span>Trusted agents</span>
          <input
            name="hosts"
            defaultValue={trusted.join(', ')}
            placeholder="claude.ai, chatgpt.com"
          />
        </label>
        <p className="note">
          {trustedOnly
            ? 'Only agents on these hosts can sign in.'
            : 'Agents on these hosts can always sign in, even while others flood the server.'}
        </p>
        <FormError error={change.error} />
        <div className="acts-row">
          <button type="submit" className="b primary" disabled={change.busy}>
            Save
          </button>
        </div>
      </form>
    </Section>
  );
}
