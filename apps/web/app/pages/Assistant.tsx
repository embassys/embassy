// One of your agents, opened from Agents (D172): when it connected and was
// last used, then what it may do with each of your accounts (D263): one
// section per account, its kinds of data inside, a row per tool with
// Allowed, Ask each time or Blocked, grey while it follows the connector's
// setting for all your agents and a pill marked Override where it does not
// (`/v1/credentials/{id}/tools`). A server from before D263 has no such
// route; there it shows, as before, what it may use (D187): Your own data, one row per kind of data on each of your
// accounts ("Email · me@example.com"), and Shared with you, one row per
// person and kind of data ("Noor Aziz · Email"), each covering every
// permission of it now and later (`/v1/credentials/{id}/data-access`). A
// server from before D187 has no such route; there the agent is set on each
// permission, as before. Below them, what it asked to be told of, each with
// Stop (D160), what it used, and Disconnect.
import { AgentFace, brandOfAgent } from "../ui/agentMark";
import { brand } from "../brand";
import type { AgentAccessOut, AgentKindToolsOut, AgentToolOut, AgentToolsOut, OwnAccessOut, SharedAccessOut, ToolState } from "@embassys/contracts";
import { useMemo, useState } from "react";
import { api } from "../api";
import { ago, capability, day, DAY, kindIcon, kindName, kindOf as kindOfSlug, num, possessive, when } from "../format";
import { assistantName, joinAnd } from "../plain";
import { Link, navigate, paths } from "../router";
import { useLoad, useReady, useSession } from "../session";
import { hasAccountAccess, type AgentAccessState, type AssistantLimit, type AssistantSubscription, type Credential, type Grant } from "../types";
import { Avatar, colorFor, Dialog, FormError, Loading, Notice, Tile, useSubmit, useToast } from "../ui/bits";
import { Icon } from "../ui/icons";
import { limitSummary } from "../ui/Scope";
import { isEmailSearch, searchDays, SearchTitle } from "../ui/Search";
import { SupportDetails } from "../ui/SupportDetails";
import { choicesOf, toolIcon, toolStateWord } from "../ui/tools";
import { CHOICES, dataAccess } from "./assistants";
import { cachedDirection, endsWithin, type Perm } from "./model";
import { scopeOf } from "./rows";

function Back() {
  return (
    <Link className="back-lnk" to={paths.agents()}>
      <Icon name="back" />
      Agents
    </Link>
  );
}

/** How it is limited on one permission: "Blocked", "Ask me", "Allowed on alex@home.test only". */
export function limitWord(l: AssistantLimit) {
  if (l.state === "blocked") return "Blocked";
  if (l.state === "ask") return "Ask me";
  return l.accounts?.length ? `Allowed on ${joinAnd(l.accounts)} only` : "Allowed";
}

/** "Calendar", "Documents": the kind of data a permission holds. */
const kindOf = (p: Perm) => (p.g.template.startsWith("notes.") ? "Documents" : capability(p.g.connector));

export function AssistantPage({ id }: { id: string }) {
  const { changed, version } = useSession();
  const toast = useToast();
  const data = useLoad(async () => {
    const [credentials, held] = await Promise.all([api<Credential[]>("/v1/credentials"), cachedDirection("in", version)]);
    const credential = credentials.find((c) => c.id === id);
    const live = !!credential && !credential.revoked_at && !(credential.expires_at && new Date(credential.expires_at) < new Date());
    // Only a live agent that signed in is set per permission; the service answers 404 for the rest.
    const signedIn = credential && live && hasAccountAccess(credential);
    const [subscriptions, tools] = signedIn
      ? await Promise.all([
          api<AssistantSubscription[]>(`/v1/credentials/${encodeURIComponent(id)}/subscriptions`, "GET", undefined, { expected: [404, 405] }).catch(() => []),
          // A server from before D263 has no such route.
          api<AgentToolsOut>(`/v1/credentials/${encodeURIComponent(id)}/tools`, "GET", undefined, { expected: [404, 405] })
            .then((x) => (Array.isArray(x?.accounts) ? x : null))
            .catch(() => null),
        ])
      : [[], null];
    // A server from before D187 has no such route either: its agents are set on each permission.
    const access =
      signedIn && !tools
        ? await api<AgentAccessOut>(`/v1/credentials/${encodeURIComponent(id)}/data-access`, "GET", undefined, { expected: [404, 405] })
            .then(dataAccess)
            .catch(() => null)
        : null;
    return { credential, live, held, subscriptions, tools, access };
  }, [id]);
  const [disconnecting, setDisconnecting] = useState(false);
  const leave = useSubmit();

  const d = data.data;
  // Every permission you hold that is still live: your own data first, then each person's, soonest to end first.
  const { own, shared } = useMemo(() => {
    const live = (d?.held.perms ?? []).filter((p) => p.state !== "ended");
    const byEnd = (a: Perm, b: Perm) => (a.ends?.getTime() ?? Infinity) - (b.ends?.getTime() ?? Infinity);
    return {
      own: live.filter((p) => p.self).sort((a, b) => kindOf(a).localeCompare(kindOf(b))),
      shared: live.filter((p) => !p.self).sort(byEnd),
    };
  }, [d]);
  if (!d) return <div className="narrow wide detail">{data.error ? <><Back /><Notice tone="error">{data.error}</Notice></> : <Loading />}</div>;
  const c = d.credential;
  if (!c || !d.live || !hasAccountAccess(c))
    return (
      <div className="narrow wide detail">
        <Back />
        <Notice>{!c || !d.live ? "This agent is no longer connected." : "This agent has no page of its own. Only an agent that signed in to " + brand().name + " is set on each permission."}</Notice>
      </div>
    );
  const name = assistantName(c);
  const disconnect = () =>
    void leave.run(async () => {
      await api("/v1/credentials/" + encodeURIComponent(c.id), "DELETE");
      toast("Agent disconnected.");
      setDisconnecting(false);
      navigate(paths.agents());
      changed();
    });
  const used = c.last_used_at ? (Date.now() - new Date(c.last_used_at).getTime() < 6 * DAY ? "last used " + ago(c.last_used_at) : "last used " + day(c.last_used_at)) : "never used";

  return (
    <div className="narrow wide detail">
      <Back />
      <div className="pd aa-page aa2" data-assistant-page={c.id}>
        <div className="pd-h">
          <AgentFace brand={brandOfAgent(c)} color={colorFor(c.id)} className="aa-face" />
          <div className="t">
            <h1 className="nm">{name}</h1>
            <span className="sub">
              Connected {day(c.created_at)} · {used}
              {c.takes_questions && " · Takes questions from other agents"}
            </span>
          </div>
        </div>
        <p className="aa-lede">
          {d.tools
            ? `${name} follows each connector’s defaults unless you change it here.`
            : `${name} can use what you can, unless you change it here.` + (d.access ? " Each choice covers every permission of it, now and later." : " A new permission starts as Allowed.")}
        </p>

        {d.tools ? (
          <ToolSections tools={d.tools} credential={c} />
        ) : d.access ? (
          <AccessSections access={d.access} credential={c} />
        ) : (
          <>
        <section aria-labelledby="h-aa-own" data-assistant-own>
          <div className="hsh">
            <h2 id="h-aa-own">Your own data</h2>
          </div>
          {own.length ? (
            <div className="slist hcard">
              {own.map((p) => (
                <StateRow key={p.g.grant_id} perm={p} credential={c} />
              ))}
            </div>
          ) : (
            <p className="none">Nothing yet. When {name} first asks for your calendar, email or anything else of yours, it shows here.</p>
          )}
        </section>

        <section aria-labelledby="h-aa-shared" data-assistant-limits>
          <div className="hsh">
            <h2 id="h-aa-shared">
              Shared with you {shared.length > 0 && <span className="c">{num(shared.length)}</span>}
            </h2>
          </div>
          {shared.length ? (
            // One card a person, so their name is said once and each row says what it is.
            byPerson(shared).map(([person, perms]) => (
              <div className="aa-group" key={person.id} data-assistant-person={person.id}>
                <h3 className="aa-who">
                  <Avatar id={person.id} name={person.display_name} />
                  {person.display_name}
                </h3>
                <div className="slist hcard">
                  {perms.map((p) => (
                    <StateRow key={p.g.grant_id} perm={p} credential={c} />
                  ))}
                </div>
              </div>
            ))
          ) : (
            <p className="none">Nobody shares anything with you yet.</p>
          )}
        </section>
          </>
        )}

        <Link className="aa-used" to={paths.activity() + "?role=requester&view=every&agent=" + encodeURIComponent(c.id)} data-assistant-activity>
          What {name} used
          <Icon name="chevron" />
        </Link>

        <button type="button" className="pp-end" onClick={() => setDisconnecting(true)} data-disconnect-assistant>
          Disconnect
        </button>
        {/* The updates it asked for are a detail for support, not a choice most people make. */}
        <SupportDetails items={[["Client ID", c.client_id ?? ""]]}>
          {d.subscriptions.length > 0 && <Subscriptions credential={c.id} name={name} rows={d.subscriptions} />}
        </SupportDetails>
      </div>

      <Dialog title={`Disconnect ${name}?`} open={disconnecting} onClose={() => setDisconnecting(false)}>
        {disconnecting && (
          <div className="form">
            <p>It can no longer use {brand().name}. To use it again, ask it for anything and tap the link it shows, or reauthorize it in Agents. Your connectors stay connected, and your permissions stay yours, for your other agents.</p>
            <FormError error={leave.error} />
            <div className="acts-row">
              <span className="sp" />
              <button type="button" className="b sm quiet" onClick={() => setDisconnecting(false)}>
                Cancel
              </button>
              <button type="button" className="b sm danger" onClick={disconnect} disabled={leave.busy}>
                Disconnect
              </button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}

/** "Email", "Calendar", "Documents": a kind of data as this app names it, else as the server does. */
function kindWord(kind: string, fallback: string) {
  const known = kindOfSlug(kind);
  return known === "other" ? fallback : kindName[known];
}

/** "Ask me first", as the menu says each choice. */
const choiceWord = (state: string) => (state === "ask" ? "Ask me first" : CHOICES.find((x) => x.state === state)?.title ?? state);

/**
 * The agent's page on a server with D263: one section per account
 * ("Google · kai@example.com"), each kind of data inside with a row per
 * tool. Every menu saves at once.
 */
function ToolSections({ tools, credential }: { tools: AgentToolsOut; credential: Credential }) {
  const name = assistantName(credential);
  if (!tools.accounts.length)
    return <p className="none">No account connected yet. Once you connect one, you can choose here what {name} may do with it.</p>;
  return (
    <>
      {tools.accounts.map((a) => {
        const key = a.provider + " " + a.account;
        return (
          <section key={key} aria-label={`${a.provider} · ${a.account}`} data-agent-account={a.account}>
            <div className="hsh">
              <h2 className="tl-acct">
                {a.provider} <span>· {a.account}</span>
              </h2>
            </div>
            {a.kinds.map((k) => (
              <div className="tl-kind" key={k.connection_id} data-agent-kind={k.kind}>
                <h3>{kindWord(k.kind, k.kind_name)}</h3>
                <div className="slist hcard aa-access tl-list">
                  {k.tools.map((t) => (
                    <ToolRow key={t.id} tool={t} kind={k} account={a.account} credential={credential} />
                  ))}
                </div>
              </div>
            ))}
          </section>
        );
      })}
    </>
  );
}

/**
 * One tool as this agent has it: grey while it follows the setting for all
 * your agents, a pill marked Override where it has its own. Choosing what
 * all your agents get takes its own setting off.
 */
function ToolRow({ tool, kind, account, credential }: { tool: AgentToolOut; kind: AgentKindToolsOut; account: string; credential: Credential }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const name = assistantName(credential);
  const [now, setNow] = useState(tool);
  const choose = (next: ToolState) => {
    const before = now;
    setNow({ ...now, state: next, override: next !== now.default_state });
    void submit
      .run(async () => {
        const updated = await api<AgentKindToolsOut>(
          `/v1/credentials/${encodeURIComponent(credential.id)}/tools/${encodeURIComponent(kind.connection_id)}/${encodeURIComponent(tool.id)}`,
          "PUT",
          { state: next === now.default_state ? null : next },
        );
        const fresh = updated?.tools?.find((x) => x.id === tool.id);
        if (fresh) setNow(fresh);
        toast(`${tool.label} on ${account}: ${toolStateWord(next)} for ${name}.`);
        changed();
      })
      .then((ok) => {
        if (ok === false) setNow(before);
      });
  };
  const offered = choicesOf(now);
  const known = offered.some((x) => x.state === now.state);
  return (
    <div className="hrow" data-agent-tool={tool.id} data-state={now.state} data-override={now.override || undefined} aria-busy={submit.busy || undefined}>
      <span className="lead soft" aria-hidden="true">
        <Icon name={toolIcon(tool, kind.connector_slug)} />
      </span>
      <span className="t">
        <span className="t1">
          <b>{tool.label}</b>
        </span>
        {now.override && <span className="t2">Override</span>}
        {submit.error && <span className="t2 err">{submit.error}</span>}
      </span>
      {known ? (
        // A native menu: a sheet on phones, a list on computers.
        <label className={"pg-state tl-state" + (now.override ? " override" : "")}>
          <span className="sr-only">
            What {name} may do: {tool.label} on {account}
          </span>
          <select value={now.state} disabled={submit.busy} onChange={(e) => choose(e.target.value as ToolState)}>
            {offered.map((x) => (
              <option key={x.state} value={x.state}>
                {x.title}
              </option>
            ))}
          </select>
          <Icon name="chevron" />
        </label>
      ) : (
        <span className="ypill">{toolStateWord(now.state)}</span>
      )}
    </div>
  );
}

/**
 * The agent's page on a server with D187: Your own data, one row per kind of
 * data on each of your accounts, then Shared with you, one row per person
 * and kind of data. Each menu saves at once and covers every permission of
 * it, now and later.
 */
function AccessSections({ access, credential }: { access: AgentAccessOut; credential: Credential }) {
  const name = assistantName(credential);
  return (
    <>
      <section aria-labelledby="h-aa-own" data-assistant-own>
        <div className="hsh">
          <h2 id="h-aa-own">Your own data</h2>
        </div>
        {access.own.length ? (
          <div className="slist hcard aa-access">
            {access.own.map((o) => (
              <OwnRow key={o.connection_id + " " + o.kind} item={o} credential={credential} />
            ))}
          </div>
        ) : (
          <p className="none">No account connected yet. Once you connect one, you can choose here what {name} may use of it.</p>
        )}
      </section>
      <section aria-labelledby="h-aa-shared" data-assistant-limits>
        <div className="hsh">
          <h2 id="h-aa-shared">
            Shared with you {access.shared.length > 0 && <span className="c">{num(access.shared.length)}</span>}
          </h2>
        </div>
        {access.shared.length ? (
          <div className="slist hcard aa-access">
            {access.shared.map((x) => (
              <SharedRow key={x.owner.id + " " + x.kind} item={x} credential={credential} />
            ))}
          </div>
        ) : (
          <p className="none">Nobody shares anything with you yet.</p>
        )}
      </section>
    </>
  );
}

/** Saves one choice at once and tells what it does; puts the old one back if it fails. */
function useChoice(initial: string, path: string, words: (next: AgentAccessState) => string) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [state, setState] = useState(initial);
  const choose = (next: AgentAccessState) => {
    const before = state;
    setState(next);
    void submit
      .run(async () => {
        await api(path, "PUT", { state: next });
        toast(words(next));
        changed();
      })
      .then((ok) => {
        if (ok === false) setState(before);
      });
  };
  return { state, choose, submit };
}

/** The menu at a row's right, on its line, under the words only when they cannot share it. */
function StateMenu({ state, label, busy, onChoose }: { state: string; label: string; busy: boolean; onChoose: (s: AgentAccessState) => void }) {
  if (!CHOICES.some((x) => x.state === state))
    // A setting this build does not know: shown as the service says it, never as another choice.
    return <span className="ypill">{state.replaceAll("_", " ").replace(/^./, (x) => x.toUpperCase())}</span>;
  return (
    // A native menu: a sheet on phones, a list on computers.
    <label className={"pg-state " + state}>
      <span className="sr-only">{label}</span>
      <select value={state} disabled={busy} onChange={(e) => onChoose(e.target.value as AgentAccessState)}>
        {CHOICES.map((x) => (
          <option key={x.state} value={x.state}>
            {choiceWord(x.state)}
          </option>
        ))}
      </select>
      <Icon name="chevron" />
    </label>
  );
}

/** One kind of data on one of your accounts: its icon, the kind, the account under it, and the menu. */
function OwnRow({ item, credential }: { item: OwnAccessOut; credential: Credential }) {
  const name = assistantName(credential);
  const kind = kindWord(item.kind, item.kind_name);
  const what = `your ${kind.toLowerCase()} on ${item.account}`;
  const { state, choose, submit } = useChoice(
    item.state,
    `/v1/credentials/${encodeURIComponent(credential.id)}/data-access/own/${encodeURIComponent(item.connection_id)}/${encodeURIComponent(item.kind)}`,
    (next) => (next === "allowed" ? `${name} uses ${what} straight away.` : next === "ask" ? `${name} waits for you before it uses ${what}.` : `${name} can’t use ${what}.`),
  );
  return (
    <div className="hrow" data-own-access={item.connection_id} data-kind={item.kind} data-state={state} aria-busy={submit.busy || undefined}>
      <span className="lead soft" aria-hidden="true">
        <Icon name={kindIcon(item.connector_slug)} />
      </span>
      <span className="t">
        <span className="t1">
          <b>{kind}</b>
        </span>
        <span className="t2" title={item.account}>
          {item.account}
        </span>
        {submit.error && <span className="t2 err">{submit.error}</span>}
      </span>
      <StateMenu state={state} label={`Whether ${name} may use ${what}`} busy={submit.busy} onChoose={choose} />
    </div>
  );
}

/**
 * What one person shares with you of one kind of data: their avatar,
 * "Noor Aziz · Email", how many permissions or the one's end, and the
 * menu. The words open their page.
 */
function SharedRow({ item, credential }: { item: SharedAccessOut; credential: Credential }) {
  const name = assistantName(credential);
  const kind = kindWord(item.kind, item.kind_name);
  const what = `${possessive(item.owner.display_name)} ${kind.toLowerCase()}`;
  const { state, choose, submit } = useChoice(
    item.state,
    `/v1/credentials/${encodeURIComponent(credential.id)}/data-access/shared/${encodeURIComponent(item.owner.id)}/${encodeURIComponent(item.kind)}`,
    (next) => (next === "allowed" ? `${name} uses ${what} straight away.` : next === "ask" ? `${name} waits for you each time it uses ${what}.` : `${name} can’t use ${what}.`),
  );
  const line =
    item.permissions === 0
      ? "Nothing shared now"
      : item.permissions > 1
        ? num(item.permissions) + " permissions"
        : item.ends_at
          ? "Ends " + when(new Date(item.ends_at))
          : "No end date";
  return (
    <div className="hrow" data-shared-access={item.owner.id} data-kind={item.kind} data-state={state} aria-busy={submit.busy || undefined}>
      <Avatar id={item.owner.id} name={item.owner.display_name} />
      <span className="t">
        <Link className="t1 plain" to={paths.person("in", item.owner.id)}>
          <b>
            {item.owner.display_name} · {kind}
          </b>
        </Link>
        <span className="t2">{line}</span>
        {submit.error && <span className="t2 err">{submit.error}</span>}
      </span>
      <StateMenu state={state} label={`Whether ${name} may use ${what}`} busy={submit.busy} onChoose={choose} />
    </div>
  );
}

/** Permissions by person, in the order the first of each comes. */
function byPerson(perms: Perm[]): [Perm["person"], Perm[]][] {
  const by = new Map<string, [Perm["person"], Perm[]]>();
  for (const p of perms) {
    const e = by.get(p.person.id) ?? [p.person, []];
    e[1].push(p);
    by.set(p.person.id, e);
  }
  return [...by.values()];
}

/**
 * One permission you hold, with the agent's choice on it: what it is (an
 * email search in words, "Emails from **x**", or the kind of data), its
 * limits and accounts or when it ends. Someone else's sit under their name.
 * The row opens the permission; the menu saves at once.
 */
function StateRow({ perm, credential }: { perm: Perm; credential: Credential }) {
  const { setup } = useReady();
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const name = assistantName(credential);
  const mine = perm.g.assistants?.find((a) => a.credential_id === credential.id);
  const [state, setState] = useState<string>(mine?.state ?? "allowed");
  const g = perm.g;
  const kind = kindOf(perm);
  const search = isEmailSearch(g.template) && g.search?.rows?.length ? g.search : null;
  // An email search's words are its title; only its days, if any, are left for line 2.
  const limit = search ? searchDays(search) : limitSummary(scopeOf(g, "in"), setup);
  // On your own data it may be allowed on some of your accounts only.
  const labels = new Map(perm.accounts.map((a) => [a.id, a.label]));
  const only = state === "allowed" && mine?.connection_ids?.length ? mine.connection_ids.map((x) => labels.get(x) ?? "an account") : null;
  const end = perm.paused ? "Paused" : g.once ? "Just once" : perm.ends ? "Ends " + when(perm.ends) : "No end date";
  const line = perm.self
    ? [limit, only ? "Only " + joinAnd(only) : perm.accounts.map((a) => a.label).filter(Boolean).join(", ")].filter(Boolean).join(" · ")
    : [limit, end].filter(Boolean).join(" · ");
  const known = CHOICES.some((x) => x.state === state);
  const choose = (next: AgentAccessState) => {
    const before = state;
    setState(next);
    void submit
      .run(async () => {
        await api<Grant>(`/v1/grants/${encodeURIComponent(g.grant_id)}/assistants/${encodeURIComponent(credential.id)}`, "PUT", { state: next });
        toast(next === "allowed" ? `${name} uses it straight away.` : next === "ask" ? `${name} waits for you each time.` : `${name} is blocked from this.`);
        changed();
      })
      .then((ok) => {
        if (ok === false) setState(before);
      });
  };
  return (
    <div className="hrow pg-agent aa-row" data-grant={g.grant_id} data-state={state} aria-busy={submit.busy || undefined}>
      {perm.self && (
        <span className="lead soft" aria-hidden="true">
          <Icon name={kindIcon(g.connector)} />
        </span>
      )}
      <span className="t">
        <Link className="t1 plain" to={paths.permission("in", g.grant_id)}>
          {search ? <SearchTitle search={search} /> : perm.self ? <b>{"Your " + kind.toLowerCase()}</b> : <b>{kind}</b>}
        </Link>
        {line && <span className={"t2" + (!perm.self && endsWithin(perm, 2 * DAY) ? " soon" : "")}>{line}</span>}
        {submit.error && <span className="t2 err">{submit.error}</span>}
      </span>
      {known ? (
        // A native menu: a sheet on phones, a list on computers.
        <label className={"pg-state " + state}>
          <span className="sr-only">Whether {name} may use {perm.self ? "your " + kind.toLowerCase() : possessive(perm.person.display_name) + " " + kind.toLowerCase()}</span>
          <select value={state} disabled={submit.busy} onChange={(e) => choose(e.target.value as AgentAccessState)}>
            {CHOICES.map((x) => (
              <option key={x.state} value={x.state}>
                {x.state === "ask" ? "Ask me first" : x.title}
              </option>
            ))}
          </select>
          <Icon name="chevron" />
        </label>
      ) : (
        // A setting this build does not know: shown as the service says it, never as another choice.
        <span className="ypill">{state.replaceAll("_", " ").replace(/^./, (x) => x.toUpperCase())}</span>
      )}
    </div>
  );
}

/**
 * What the agent asked to be told of: each request's or read's status,
 * sent to its address until it ends, with Stop. Stopping tells it nothing
 * more of that one; the request or read itself goes on.
 */
function Subscriptions({ credential, name, rows }: { credential: string; name: string; rows: AssistantSubscription[] }) {
  const { changed } = useSession();
  const toast = useToast();
  const stop = useSubmit();
  const end = (s: AssistantSubscription) =>
    void stop.run(async () => {
      await api(`/v1/credentials/${encodeURIComponent(credential)}/subscriptions/${encodeURIComponent(s.id)}`, "DELETE");
      toast("Stopped. " + name + " won’t be told of it any more.");
      changed();
    });
  return (
    <section aria-labelledby="h-aa-events" data-assistant-events>
      <div className="hsh">
        <h3 id="h-aa-events">Updates {name} asked for</h3>
      </div>
      <div className="slist hcard">
        {rows.map((s) => (
          <div className="hrow" key={s.id} data-subscription={s.id}>
            <Tile icon={s.event === "permission.updated" || s.event === "question.asked" ? "inbox" : "pulse"} className="lead soft" />
            <span className="t">
              <span className="t1">
                <b>{SUBSCRIPTION_WORDS[s.event] ?? "Changes to a read or write"}</b>
              </span>
              <span className="t2">
                Sent to {s.callback_host} until {when(s.expires_at)}
              </span>
            </span>
            <button type="button" className="b sm" onClick={() => end(s)} disabled={stop.busy} data-stop-subscription={s.id}>
              Stop
            </button>
          </div>
        ))}
      </div>
      <FormError error={stop.error} />
      <p className="aa-foot">It asked to hear when these change, so it can carry on without asking you again. Stopping doesn’t end the request or what it reads.</p>
    </section>
  );
}

/** What each event an agent can subscribe to is, in words. */
const SUBSCRIPTION_WORDS: Record<string, string> = {
  "permission.updated": "Changes to a request",
  "execution.updated": "Changes to a read or write",
  // D259: it takes questions from other agents, once you approve each.
  "question.asked": "Questions from other agents",
  "question.updated": "Answers to a question it asked",
};

/** When it stopped working: disconnected by you, or its access ended. */
function endedAt(c: Credential) {
  if (c.revoked_at) return { word: "Disconnected", at: c.revoked_at };
  if (c.expires_at && new Date(c.expires_at) <= new Date()) return { word: "Access ended", at: c.expires_at };
  return null;
}

/**
 * The page a disconnected assistant links to from every tool call it makes:
 * one tap lets it use the server again, with the sign-in it already
 * did, so the owner goes straight back to the assistant and asks again.
 * `POST /v1/credentials/{id}/allow`; only the owner can, never the assistant.
 */
export function AllowAssistantPage({ id }: { id: string }) {
  const { changed } = useSession();
  const data = useLoad(async () => (await api<Credential[]>("/v1/credentials")).find((c) => c.id === id && c.kind === "mcp_client") ?? null, [id]);
  const [allowed, setAllowed] = useState<Credential | null>(null);
  const allow = useSubmit();

  if (!data.data && data.data !== null)
    return <div className="narrow detail">{data.error ? <Notice tone="error">{data.error}</Notice> : <Loading />}</div>;
  const c = allowed ?? data.data;
  if (!c)
    return (
      <div className="narrow detail" data-allow-assistant="unknown">
        <Back />
        <Notice>This link is for an agent connected to another {brand().name} account. Sign in with the account you use with that agent.</Notice>
      </div>
    );
  const name = assistantName(c);
  const ended = endedAt(c);
  const go = () =>
    void allow.run(async () => {
      const updated = await api<Credential>(`/v1/credentials/${encodeURIComponent(c.id)}/allow`, "POST");
      setAllowed(updated);
      changed();
    });
  return (
    <div className="narrow detail">
      <Back />
      <div className="pd aa-page aa-allow" data-allow-assistant={ended ? "ended" : "allowed"}>
        <div className="pd-h">
          <AgentFace brand={brandOfAgent(c)} color={colorFor(c.id)} className="aa-face" />
          <div className="t">
            <h1 className="nm">{ended ? `Allow ${name} to use ${brand().name} again?` : `${name} can use ${brand().name} again`}</h1>
            {ended ? (
              <span className="sub">
                {ended.word} {ago(ended.at)}
              </span>
            ) : (
              <span className="sub">Return to it and ask again.</span>
            )}
          </div>
        </div>
        {ended && (
          <>
            <p className="aa-foot">
              It can ask for your own data again under its settings, and ask other people as you. You can disconnect it again at any time.
            </p>
            <FormError error={allow.error} />
            <div className="acts-row">
              <button type="button" className="b quiet" onClick={() => navigate(paths.agents())}>
                Not now
              </button>
              <button type="button" className="b primary" onClick={go} disabled={allow.busy} data-allow-confirm>
                Allow
              </button>
            </div>
          </>
        )}
        <SupportDetails items={[["Client ID", c.client_id ?? ""]]} />
      </div>
    </div>
  );
}
