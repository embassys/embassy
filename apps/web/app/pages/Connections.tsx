// Connectors and Agents (D171), each reached from Home and the account menu.
// Connectors: one row per sign-in (D156), one to sign in to again first, each
// opening its own page, then Add a connector. Agents: the agents you connected,
// each opening its own page, then the address for another one.
import { AgentFace, brandOfAgent } from "../ui/agentMark";
import { brand } from "../brand";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { needsReconnect } from "../App";
import { ago, DAY, day, full, plural } from "../format";
import { assistantName } from "../plain";
import { Link, navigate, paths, useSearchParam } from "../router";
import { useQueryLoad } from "../../start/queries";
import { useGuest, useReady, useSession } from "../session";
import { hasAccountAccess, isBuiltIn, isLocationDevice, type AgentClient, type Credential } from "../types";
import { colorFor, copyText, Dialog, FormError, Loading, Notice, Tile, useSubmit, useToast } from "../ui/bits";
import { Icon } from "../ui/icons";
import { AccountTile } from "../ui/entities";
import { PageTitle } from "../ui/title";
import { ConnectButton } from "./RequestCard";
import { accessLimits, limitsLoad } from "./assistants";
import { stateOf } from "./Connection";
import { firstOf, limitsLine, listedSignIns, providerName, providerLine, type SignIn } from "./signIns";
import { cached } from "../../start/context";
import { directionLoad } from "./model";
/**
 * Embassy (D40): the page's load, as a query its route loads first.
 * The permissions' load already has every account, disconnected ones too, and who uses each;
 * moving here from Home or You share reuses it.
 */
export const accountsLoad = (showRevoked: boolean, guest: boolean) => ({
  queryKey: ["accounts", showRevoked, guest],
  queryFn: async () => {
    const [out, credentials] = await Promise.all([
      cached(directionLoad("out", guest)),
      guest ? ([] as Credential[]) : api<Credential[]>("/v1/credentials" + (showRevoked ? "" : "?include_revoked=false")),
    ]);
    const people = new Map<string, Set<string>>();
    // Every account a permission covers counts it, not just a permission's only one.
    for (const p of out.perms) {
      if (p.state === "ended") continue;
      for (const { id } of p.accounts) {
        const set = people.get(id);
        if (set) set.add(p.person.id);
        else people.set(id, new Set([p.person.id]));
      }
    }
    return { connections: out.connections, people, credentials, perms: out.perms };
  },
});

export function ConnectionsPage() {
  const { setup } = useReady();
  // A guest has connectors to answer with, and no agents.
  const guest = useGuest();
  const data = useQueryLoad(accountsLoad(false, guest)); // Embassy (D40): what the route loaded.
  // Home's "Add a connector" opens the dialog straight away.
  const [add, setAdd] = useSearchParam("add", "");
  const [adding, setAddingState] = useState(add === "1");
  const setAdding = (open: boolean) => {
    setAddingState(open);
    if (!open && add) setAdd("");
  };
  const d = data.data;
  // Embassy's addition (D232): the last choice defines a connector of your own, while custom connectors are On.
  const custom = !!setup.developers && !guest;
  // One row per sign-in, with each of its services (D156); one to sign in to again comes first.
  const signIns = d ? listedSignIns(d.connections).sort((a, b) => Number(needsReconnect(firstOf(b))) - Number(needsReconnect(firstOf(a)))) : [];
  return (
    <div className="narrow wide accounts">
      <Link className="back-lnk" to={paths.home()}>
        <Icon name="back" />
        Home
      </Link>
      <PageTitle kind="connections" title={guest ? "Your connectors" : "Connectors"}>
        <p className="lede-line">The accounts and devices your data comes from. Connecting one shares nothing by itself.</p>
      </PageTitle>
      {!d ? (
        data.error ? <Notice tone="error">{data.error}</Notice> : <Loading />
      ) : (
        <div className="slist hcard" data-connectors>
          {signIns.map((s) => (
            <ConnectorRow key={s.key} s={s} people={new Set(s.services.flatMap((x) => [...(d.people.get(x.id) ?? [])])).size} />
          ))}
          <div className="hfoot">
            <button type="button" className="hadd" onClick={() => setAdding(true)} data-add-connector>
              <Tile icon="plus" className="lead dash" />
              Add a connector
            </button>
          </div>
        </div>
      )}

      <Dialog title="Add a connector" open={adding} onClose={() => setAdding(false)}>
        {setup.connectors.length ? (
          <div className="form">
            <p className="note">Choose a service. You approve access directly with that provider.</p>
            <div className="pick">
              {setup.connectors.map((c) => (
                <ConnectButton key={c.slug} slug={c.slug} label={c.display_name + " ↗"} className="b" />
              ))}
              {custom && <CustomConnector />}
            </div>
            <p className="note">Connecting shares nothing with other people. Your own agents can use it without asking, unless you set one to Ask me first or Blocked on its page.</p>
          </div>
        ) : (
          // Before any service is set up: the admin is pointed to the fix, anyone else to the admin.
          <div className="form" data-no-services>
            {setup.admin ? (
              <>
                <p>No services are set up on this server yet. Set one up, such as Google, and then add your account.</p>
                <div className="acts-row">
                  <span className="sp" />
                  <Link className="b sm primary" to="/app/admin/services">
                    Set up services
                  </Link>
                </div>
              </>
            ) : (
              <p>No services are set up on this server yet. Ask your admin to set one up, such as Google, and then add your account.</p>
            )}
            {custom && (
              <div className="pick">
                <CustomConnector />
              </div>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}

/** The add dialog's last choice (D232): the developer portal, where you define a connector of your own. */
function CustomConnector() {
  return (
    <Link className="b" to="/app/developers" data-custom-connector>
      Custom connector
    </Link>
  );
}

/**
 * A sign-in: the account (its email), the provider and its services, then one status at
 * the right, or how many people use it. The whole row opens the account's
 * page, where Disconnect, Remove and Rename are.
 */
function ConnectorRow({ s, people }: { s: SignIn; people: number }) {
  // The row speaks for the service that needs attention first.
  const c = firstOf(s);
  const name = providerName(c);
  const device = isLocationDevice(c.connector_slug);
  const builtIn = isBuiltIn(c.connector_slug);
  const state = stateOf(c);
  return (
    <Link className="hrow" to={paths.connection(c.id)} data-connection={c.id} data-sign-in={s.services.map((x) => x.id).join(" ")}>
      <AccountTile slug={c.connector_slug} name={c.connector_display_name} warn={!!state} size="lg" />
      <span className="t">
        <span className="t1">
          <b>{device || builtIn ? name : s.label}</b>
        </span>
        <span className="t2">{device ? "From " + s.label : builtIn ? "Built in" : providerLine(s.services, name)}</span>
        {/* Each service's time limit (D249), when one has one. */}
        {limitsLine(s.services) && (
          <span className="t2" data-connector-limits>
            {limitsLine(s.services)}
          </span>
        )}
      </span>
      {state ? (
        <span className="ypill amb" data-account-state>
          {state.word}
        </span>
      ) : (
        people > 0 && !builtIn && <span className="hdue ac-use">{plural(people, "person uses", "people use")} it</span>
      )}
      <Icon name="chevron" className="hchev" />
    </Link>
  );
}

/** "From home.example.org" for an agent whose client ID is its own web address. */
function siteOf(c: Credential) {
  try {
    const u = new URL(c.client_id ?? "");
    return u.protocol === "https:" ? u.host : "";
  } catch {
    return "";
  }
}

/** When an agent was last used, in a few words: "used today", "last used 3 Oct", "never used". */
function usedLine(c: Credential) {
  if (c.revoked_at) return "disconnected " + full(c.revoked_at);
  if (c.expires_at && new Date(c.expires_at) < new Date()) return "expired";
  if (!c.last_used_at) return "never used";
  return Date.now() - new Date(c.last_used_at).getTime() < 6 * DAY ? "used " + ago(c.last_used_at) : "last used " + day(c.last_used_at);
}

export function AgentsPage() {
  const { setup } = useReady();
  const { changed } = useSession();
  const guest = useGuest();
  const toast = useToast();
  // Disconnected agents are history: the server leaves them out unless asked.
  const [showRevoked, setShowRevoked] = useState(false);
  const data = useQueryLoad(accountsLoad(showRevoked, guest)); // Embassy (D40): what the route loaded.
  // Where each agent asks you first or is blocked, on the permissions you hold.
  const limits = useQueryLoad(limitsLoad());
  const [agent, setAgent] = useState<Credential | null>(null);
  const [reauthorize, setReauthorize] = useState<null | { client_id: string; name: string }>(null);
  const act = useSubmit();
  const mcp = useRef<HTMLElement>(null);

  // A guest has no agents.
  useEffect(() => {
    if (guest) navigate(paths.connections(), { replace: true });
  }, [guest]);

  const disconnectAgent = () =>
    void act.run(async () => {
      await api("/v1/credentials/" + agent!.id, "DELETE");
      toast("Agent disconnected.");
      setAgent(null);
      changed();
    });

  // Where each agent is Blocked or asks first: its settings per account and
  // per person and kind of data (D187), else on an older server per permission.
  const limited = useMemo(() => {
    const by = new Map<string, AgentLimits>();
    for (const [id, access] of limits.data?.access ?? []) by.set(id, { ...accessLimits(access), perPermission: false });
    for (const [grant, list] of limits.data?.byGrant ?? [])
      for (const l of list) {
        if (l.state === "off" || limits.data?.access.has(l.id)) continue;
        const n = by.get(l.id) ?? { ask: [], blocked: [], perPermission: true };
        n[l.state].push(grant);
        by.set(l.id, n);
      }
    return by;
  }, [limits.data]);

  const d = data.data;
  // An older server lists disconnected agents too; they wait behind Show.
  const credentials = (d?.credentials ?? []).filter((c) => showRevoked || !c.revoked_at);
  const revoked = credentials.filter((c) => c.revoked_at).length;
  return (
    <div className="narrow wide accounts agents-page">
      <Link className="back-lnk" to={paths.home()}>
        <Icon name="back" />
        Home
      </Link>
      <PageTitle kind="agents" title="Agents">
        <p className="lede-line">The agents you connected. Each one can use what you have and what others share with you.</p>
      </PageTitle>
      {act.error && <Notice tone="error">{act.error}</Notice>}
      {!d ? (
        data.error ? <Notice tone="error">{data.error}</Notice> : <Loading />
      ) : (
        <>
          {credentials.length > 0 && (
            <div className="slist hcard" data-agents>
              {credentials.map((c) => (
                <AgentRow key={c.id} c={c} limits={limited.get(c.id)} onDisconnect={setAgent} onReauthorize={setReauthorize} />
              ))}
            </div>
          )}

          <section className="card ag-connect" aria-labelledby="h-connect-agent">
            <div className="t">
              <h2 id="h-connect-agent">Connect {credentials.some((c) => !c.revoked_at) ? "another" : "an"} agent</h2>
              <p>In your agent, add a remote MCP server with this address, then sign in when it asks.</p>
              {setup.mcp_url ? (
                <code id="mcp-url" ref={mcp}>
                  {setup.mcp_url}
                </code>
              ) : (
                <p className="note">The server address has not been configured.</p>
              )}
              {setup.mcp_url && (setup.agent_clients ?? []).map((client) => <AgentClientId key={client.client_id} client={client} onCopied={toast} />)}
            </div>
            {setup.mcp_url && (
              <button type="button" className="b sm tint" onClick={async () => toast((await copyText(setup.mcp_url!, mcp.current)) ? "Server address copied." : "Selected. Copy it with your keyboard.")}>
                Copy address
              </button>
            )}
          </section>

          <p className="ag-foot">
            {showRevoked && plural(revoked, "disconnected agent") + " · "}
            <button type="button" className="lnk" aria-expanded={showRevoked} onClick={() => setShowRevoked(!showRevoked)} data-show-revoked>
              {showRevoked ? "Hide disconnected agents" : "Show disconnected agents"}
            </button>
          </p>
          <details className="info">
            <summary>Reconnecting a disconnected or expired agent</summary>
            <p>Ask the agent for anything: it shows a link that allows it again in one tap. Or reauthorize it here, then ask it again. Sign-ins from before you disconnected it stay invalid.</p>
            <button type="button" className="b sm" onClick={() => setReauthorize({ client_id: "", name: "" })}>
              Reauthorize a client
            </button>
          </details>
        </>
      )}

      <Dialog title={agent ? `Disconnect ${assistantName(agent)}?` : ""} open={!!agent} onClose={() => setAgent(null)}>
        {agent && (
          <div className="form">
            <p>It can no longer use {brand().name}. To use it again, ask it for anything and tap the link it shows, or reauthorize it here. Your connectors stay connected.</p>
            <FormError error={act.error} />
            <div className="acts-row">
              <span className="sp" />
              <button type="button" className="b sm quiet" onClick={() => setAgent(null)}>
                Cancel
              </button>
              <button type="button" className="b sm danger" onClick={disconnectAgent} disabled={act.busy}>
                Disconnect
              </button>
            </div>
          </div>
        )}
      </Dialog>
      <Reauthorize target={reauthorize} onClose={() => setReauthorize(null)} />
    </div>
  );
}

/**
 * A client ID to give an agent that asks for one instead of registering
 * itself (D265), named by its client's name.
 */
function AgentClientId({ client, onCopied }: { client: AgentClient; onCopied: (message: string) => void }) {
  const code = useRef<HTMLElement>(null);
  return (
    <div className="ag-client" data-agent-client={client.client_id}>
      <p>If {client.name ?? "your agent"} asks for a client ID, use this one.</p>
      <code ref={code}>{client.client_id}</code>
      <button type="button" className="lnk" onClick={async () => onCopied((await copyText(client.client_id, code.current)) ? "Client ID copied." : "Selected. Copy it with your keyboard.")}>
        Copy client ID
      </button>
    </div>
  );
}

/**
 * One agent. One that signed in opens its own page: what it may do with your
 * accounts, and Disconnect. API keys and disconnected agents keep their
 * button, as in the Apple app.
 */
function AgentRow({
  c,
  limits,
  onDisconnect,
  onReauthorize,
}: {
  c: Credential;
  limits?: AgentLimits;
  onDisconnect: (c: Credential) => void;
  onReauthorize: (t: { client_id: string; name: string }) => void;
}) {
  const live = !c.revoked_at && !(c.expires_at && new Date(c.expires_at) < new Date());
  const site = siteOf(c);
  const used = usedLine(c);
  const t2 = site ? `${site} · ${used}` : used.replace(/^./, (x) => x.toUpperCase());
  const pill = live && limits ? limitPill(limits) : "";
  const face = <AgentFace brand={brandOfAgent(c)} color={colorFor(c.id)} />;
  const text = (
    <span className="t">
      <span className="t1">
        <b>{assistantName(c)}</b>
      </span>
      <span className="t2">{t2}</span>
    </span>
  );
  if (live && hasAccountAccess(c))
    return (
      <Link className="hrow" to={paths.assistant(c.id)} data-credential={c.id}>
        {face}
        {text}
        {pill && <span className="hdue">{pill}</span>}
        <Icon name="chevron" className="hchev" />
      </Link>
    );
  return (
    <div className={"hrow" + (live ? "" : " gone")} data-credential={c.id}>
      {face}
      {text}
      {live ? (
        <button type="button" className="b sm" onClick={() => onDisconnect(c)} aria-label={"Disconnect " + assistantName(c)}>
          Disconnect
        </button>
      ) : (
        c.client_id && (
          <button type="button" className="b sm" onClick={() => onReauthorize({ client_id: c.client_id!, name: c.name })}>
            Reauthorize
          </button>
        )
      )}
    </div>
  );
}

/**
 * Where one agent is Blocked or asks you first: each row's label on its page
 * (D187), or on a server from before it each permission's id.
 */
interface AgentLimits {
  ask: string[];
  blocked: string[];
  perPermission: boolean;
}

/**
 * What limits an agent, in a few words: "Blocked on Email · kai@work.com",
 * "Blocked on 2 kinds of data", else "Asks you first on …"; nothing when it
 * is Allowed on everything. On a server from before D187, permissions.
 */
function limitPill(limits: AgentLimits): string {
  const say = (items: string[], start: string) => {
    if (!items.length) return "";
    if (limits.perPermission) return `${start} ${plural(items.length, "permission")}`;
    if (items.length === 1) return `${start} ${items[0]}`;
    return `${start} ${plural(items.length, "kind of data", "kinds of data")}`;
  };
  return say(limits.blocked, "Blocked on") || say(limits.ask, "Asks you first on");
}

function Reauthorize({ target, onClose }: { target: null | { client_id: string; name: string }; onClose: () => void }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void submit.run(async () => {
      await api("/auth/delegations", "POST", { client_id: form.get("client_id"), name: form.get("name") });
      toast("Allowed again. Ask your agent again.");
      onClose();
      changed();
    });
  };
  return (
    <Dialog title="Reauthorize an OAuth client" open={!!target} onClose={onClose}>
      {target && (
        <form className="form" onSubmit={save}>
          <p>Use the exact client ID from your agent’s authorization screen. If it signed in again since you disconnected it, it works at once; otherwise it asks you to sign in.</p>
          <label className="fld">
            <span>Client ID</span>
            <input name="client_id" defaultValue={target.client_id} readOnly={!!target.client_id} required maxLength={2048} />
          </label>
          <label className="fld">
            <span>Agent name</span>
            <input name="name" defaultValue={target.name} required maxLength={120} />
          </label>
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="b sm primary" disabled={submit.busy}>
              Reauthorize
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
