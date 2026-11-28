// One permission on its own page (D170, D188): the kind's tile and title
// ("Noor's email") and why they asked, in two lines; then one card with what
// they can do, which data, who it is with, how long, what it includes, the
// accounts and whether results wait for approval; then your agents, its
// recent use and ending it.
import { AgentFace, brandOfAgent, brandOfClient, type AgentBrand } from "../ui/agentMark";
import { useEffect, useState } from "react";
import { api } from "../api";
import { capital, DAY, day, fieldLabel, firstName, kindIcon, num, possessive, sameDay, templateSlug, when } from "../format";
import { assistantName, busyOnly, docChangeLine, isDocWrite, ownerChoosesEnd, longWeekday } from "../plain";
import type { AgentAccessState, AssistantOnPermission, Credential, Grant, SearchRow, SearchWords } from "../types";
import { Link, navigate, paths } from "../router";
import { useLoad, useReady, useSession } from "../session";
import { Avatar, colorFor, FormError, Loading, Notice, useSubmit, useToast } from "../ui/bits";
import { AccountsLine } from "../ui/entities";
import { Icon } from "../ui/icons";
import { PermissionAccounts, usableAccounts } from "./accounts";
import { CHOICES, thingOf } from "./assistants";
import { EndAccess, endTarget, type EndTarget } from "./dialogs";
import { cachedDirection, endedText, endsWithin, loadPerm, type Dir, type Perm } from "./model";
import { Back } from "./Person";
import { accountRefs, PausedNote, scopeOf } from "./rows";
import { kindOf as partKind, resourceParts, roleOf } from "./preview";
import { LongerDialog, PartsDialog, ReviewDialog, soonerChoices, SoonerDialog, type EditablePart } from "./PermChange";
import { includedLists, limitWords } from "../ui/Scope";
import { datesText, isEmailSearch, searchQuery, valueText } from "../ui/Search";
import { DocChange, docQuery, WhichDocuments } from "../ui/Docs";
import { listWords, MainAction, readParts, RecentUses } from "./PermLayout";
import { RequestHead } from "./request/Head";
import { CardRow, CHECK_EACH_INFO, SwitchRow } from "./request/rows";

/**
 * A limit as a labelled row, as the phones draw it (D188): the dates as
 * "Dates" and "From now on", what it covers by its kind's noun ("Events",
 * "Emails") and the words lowercased, "Title contains “offsite”" as
 * "title contains “offsite”"; anything else by its own label.
 */
function limitRow(l: { icon: string; text: string }, kind: string): [string, string] {
  if (l.icon === "calendar") return ["Dates", capital(l.text.replace(/^(Events|Emails) /, ""))];
  const parts = l.text.split(": ");
  if (parts.length === 2) return [parts[0]!, parts[1]!];
  const noun = kind === "email" ? "Emails" : kind === "event" || kind === "availability" ? "Events" : "Limit";
  return [noun, l.text.replace(/^./, (c) => c.toLowerCase())];
}

/** One condition in words, lowercased as it continues "Emails …": "sent to hello@embassys.ai", "subject has “invoice”". */
function said(row: SearchRow): string {
  const label = (row.label ?? "").replace(/^./, (c) => c.toLowerCase());
  if (row.rows?.length) return `${label || (row.join === "or" ? "any of" : "all of")}: ${(row.summary ?? row.rows.map(said).join(` ${row.join ?? "and"} `)).replace(/^./, (c) => c.toLowerCase())}`;
  if (row.dates) return `${label.startsWith("not") ? "not received" : "received"} ${datesText(row.dates)}`;
  return `${label} ${(row.values ?? []).map(valueText).join(` ${row.join ?? "or"} `)}`.trim();
}

/**
 * An email search as the card's labelled rows, as the phone apps draw them
 * (D188): "Dates" and the days received first, then "Emails" and each other
 * condition ("sent to hello@embassys.ai", "subject has “invoice”"); when any
 * one is enough, one Emails row with "or" between them. Then See the exact
 * search.
 */
function Conditions({ id, search, query }: { id: string; search?: SearchWords | null; query: string }) {
  const rows = search?.rows ?? [];
  const any = search?.join === "or" && rows.length > 1;
  const lines: [string, string][] = !rows.length
    ? [["Emails", `match “${query}”`]]
    : any
      ? [["Emails", rows.map(said).join(" or ")]]
      : [
          ...rows.filter((r) => r.dates && !r.rows?.length).map((r): [string, string] => ["Dates", (r.label ?? "").startsWith("Not") ? "not " + datesText(r.dates!) : datesText(r.dates!)]),
          ...rows.filter((r) => !(r.dates && !r.rows?.length)).map((r): [string, string] => ["Emails", said(r)]),
        ];
  return (
    <>
      {lines.map(([label, value], i) => (
        <CardRow key={i} id={`cond-${id}-${i}`} label={label} value={value} data={{ "data-condition": "" }} />
      ))}
      {rows.length > 0 && query && (
        <div className="rq-row rq-raw" data-which-emails>
          <details className="sw-raw">
            <summary>
              See the exact search
              <Icon name="chevron" />
            </summary>
            <code data-query>{query}</code>
          </details>
        </div>
      )}
    </>
  );
}

/**
 * How long access lasts, as the terms card's Access row says it: "Ends Sun 19
 * Oct", "One use, ends 19 Oct", "No end date", and within two days "Ends
 * tomorrow 13:20" in the flag colour. An ended permission says what it
 * was: "Was until 19 Oct".
 */
function howLong(perm: Perm): { text: string; soon: boolean } {
  const ends = perm.ends;
  if (perm.state === "ended") return { text: perm.g.once ? "One use" : ends ? "Was until " + day(ends) : "No end date", soon: false };
  if (perm.g.once) return { text: "One use" + (ends ? ", ends " + day(ends) : ""), soon: false };
  if (!ends) return { text: "No end date", soon: false };
  return { text: "Ends " + when(ends), soon: endsWithin(perm, 2 * DAY) };
}


export function PermissionPage({ dir, id }: { dir: Dir; id: string }) {
  const { setup, me } = useReady();
  const { version } = useSession();
  const data = useLoad(() => cachedDirection(dir, version), [dir, version]);
  const [ending, setEnding] = useState<EndTarget[] | null>(null);
  const [editAccounts, setEditAccounts] = useState(false);
  // Which change is open: share less, end sooner, approve each one, or ask for longer.
  const [changing, setChanging] = useState<"" | "parts" | "sooner" | "review" | "longer">("");
  const found = data.data?.perms.find((p) => p.g.grant_id === id);
  // Beyond the loaded lists (over 2,000 permissions), the permission is read on its own.
  const lookup = !!data.data && !found;
  const direct = useLoad(
    async () => (lookup && data.data ? loadPerm(id, dir, data.data.connections, me.id) : undefined),
    [id, dir, lookup],
  );
  // The permission itself: a per-action permission's scope and one use, when
  // the lists could not add them; for a permission you hold, your assistants
  // on it and a request for longer still waiting; for one you share, whether
  // it can be changed now; and why an ended one ended.
  const unscoped = !!found && ownerChoosesEnd(found.g.template) && found.g.once === undefined;
  const terms = useLoad(
    async () => api<Grant>("/v1/grants/" + encodeURIComponent(id), "GET", undefined, { quiet: true }).catch(() => null),
    [id, dir, version],
  );
  // Your assistants by credential, disconnected ones included, so each use names the one that made it.
  const credentials = useLoad(async () => (dir === "in" ? api<Credential[]>("/v1/credentials", "GET", undefined, { quiet: true }).catch(() => []) : []), [dir]);
  const listed = found && terms.data && unscoped ? { ...found, g: { ...found.g, scope: terms.data.scope ?? null, once: !!terms.data.once, search: terms.data.search ?? null } } : found;
  const perm = listed ?? direct.data ?? undefined;
  // Yours, held by you: each of your assistants and whether it may use it.
  const assistants = dir === "in" ? (terms.data?.assistants ?? direct.data?.g.assistants ?? null) : null;
  if (!data.data) return <div className="narrow wide">{data.error ? <Notice tone="error">{data.error}</Notice> : <Loading />}</div>;
  if (!perm && lookup && direct.data === undefined && !direct.error) return <div className="narrow wide"><Loading /></div>;
  if (!perm)
    return (
      <div className="narrow wide detail">
        <Back dir={dir} />
        <Notice>This permission is no longer listed.</Notice>
      </div>
    );
  const g = perm.g;
  const other = perm.person;
  const first = firstName(other.display_name);
  const ended = perm.state === "ended";
  const checks = g.review_requirements || {};
  const scope = scopeOf(g, dir);
  const mutation = setup?.catalog.flatMap((c) => c.templates ?? []).find((t) => t.ref === g.template)?.effect === "mutation" || "before_mutation" in checks;
  const lists = includedLists({ ...scope, effect: mutation ? "mutation" : undefined }, setup, g.attachment_downloads);
  // An email search's chips are its own; a document search's words and a document change are drawn in full.
  const searching = isEmailSearch(g.template);
  const query = searchQuery(g.template, g.params);
  const docWords = docQuery(g.template, g.params);
  const docWrite = mutation && isDocWrite(g.template);
  const limits = searching || docWords || docWrite ? [] : limitWords(scope, setup);
  // You decide on your own permission and on what you share; otherwise the owner does.
  const youDecide = dir === "out" || perm.self;
  const holder = dir === "in" && !perm.self;
  const offered = setup?.catalog.flatMap((c) => c.templates ?? []).find((t) => t.ref === g.template)?.returned_fields ?? g.returned_fields;
  const kind = partKind(g.connector, g.template_name, offered, busyOnly(g.template, g.params, g.scope));
  const shared = readParts(kind, g.returned_fields, holder ? first + " is" : "you’re");
  const action = mutation
    ? ["email.send_to", "calendar.write"].includes(templateSlug(g.template))
      ? lists.kind === "email"
        ? `Send emails, each one confirmed by ${youDecide ? "you" : first} first`
        : `Add events, each one confirmed by ${youDecide ? "you" : first} first`
      : docWrite
        ? docChangeLine(g.template)
        : lists.kind === "email"
          ? "Send one email"
          : lists.kind === "event" || lists.kind === "availability"
            ? "Add one event"
            : "Make one change"
    : "";
  // Results: who approves each one, or straight away; left out when the permission was read without its review choice.
  const results: { text: string; icon?: "status" } | null =
    "before_release" in checks
      ? checks.before_release
        ? { text: youDecide ? "You check each one" : `${first} checks each one`, icon: "status" }
        : { text: "Shared as they are" }
      : "before_mutation" in checks
        ? checks.before_mutation
          ? { text: youDecide ? "You confirm each one" : `${first} confirms each one`, icon: "status" }
          : { text: "Runs straight away" }
        : null;
  const lasting = howLong(perm);
  // The owner sees which accounts answer; someone else never does.
  const accounts = dir === "out" || perm.self ? accountRefs(perm) : [];
  const ownAccounts = perm.self && !accounts.length ? (terms.data?.accounts ?? []).map((a) => ({ id: a.connection_id, label: a.label, slug: g.connector, name: g.connector })) : accounts;
  // Accounts can be changed only on a live permission you share, when another account could be chosen.
  const others = usableAccounts(data.data.connections, g.connector, g.template).filter((c) => !perm.accounts.some((a) => a.id === c.id));
  const editable = dir === "out" && !perm.self && !ended && g.requester.id !== g.owner.id && perm.accounts.length + others.length > 1;
  // A use names the assistant that made it, when the log says which.
  const names = new Map([...(credentials.data ?? []).map((c) => [c.id, assistantName(c)] as const), ...(assistants ?? []).map((a) => [a.credential_id, assistantName(a)] as const)]);
  const askedBy = terms.data?.requested_by_credential_id;
  const why = g.purpose
    ? dir === "out" && !perm.self
      ? { text: g.purpose, say: { id: other.id }, who: possessive(first) + " agent" + (g.valid_from ? " · " + day(g.valid_from) : "") }
      : {
          text: g.purpose,
          say: { id: askedBy || me.id, brand: brandOfAgent((credentials.data ?? []).find((c) => c.id === askedBy)) },
          who: ((askedBy && names.get(askedBy)) || "Your agent") + " asked" + (g.valid_from ? " · " + day(g.valid_from) : ""),
        }
    : null;
  const resource = thingOf(g.connector);
  // Changing it (2026-10-14): only towards less access, only by the owner, only while it lasts.
  const canChange = dir === "out" && !perm.self && !ended && !!terms.data?.can_change;
  // The parts it shares and the fields each stands for; fields without a part of their own are listed by name.
  const editableParts: EditablePart[] =
    kind === "availability"
      ? []
      : [
          ...resourceParts(kind, g.returned_fields)
            .filter((x) => x.fields.length)
            .map((x) => ({ label: x.label, fields: x.fields })),
          ...g.returned_fields.filter((f) => f !== "id" && !roleOf(kind, f)).map((f) => ({ label: fieldLabel(setup, f, g.connector), fields: [f] })),
        ];
  // An action's parts are its receipt; one part leaves nothing to leave out.
  const changeParts = canChange && !mutation && editableParts.length > 1;
  const changeEnd = canChange && !g.once && soonerChoices(perm.ends).length > 0;
  const changeReview = canChange && !!terms.data?.review_available && !!results && !results.icon;
  // Asking for longer: on someone else's permission you use, with an end that isn't one use.
  const askLonger = holder && !ended && (terms.data?.can_extend ?? (!!terms.data && !!g.valid_until && !g.once));
  // The request for longer still waiting, from the permission itself or from the requests you sent.
  const pendingLonger = terms.data?.extension_request_id ?? data.data.waiting.find((r) => r.extends?.grant_id === g.grant_id)?.id ?? null;
  const maxDays = setup?.catalog.flatMap((c) => c.templates ?? []).find((t) => t.ref === g.template)?.max_validity_days;
  const soon = !ended && endsWithin(perm, 2 * DAY);
  // Includes, as the request card says it: everything, or everything but the parts left out.
  // What it does share, in a positive list ("Sender, subject and date"); "Everything" when nothing is left out.
  const includes = shared.left.length && shared.rows.length ? shared.rows.length === 1 ? shared.rows[0]! : capital(listWords(shared.rows)) : "Everything";
  return (
    <div className="narrow wide detail pg2">
      <Back dir={dir} />
      <div className="pp perm-page" data-permission={g.grant_id} data-state={perm.state}>
        <RequestHead
          title={`${holder ? possessive(first) : "Your"} ${resource}`}
          icon={kindIcon(g.connector)}
          person={null}
          status={ended ? { text: endedText({ ...g, revoke_reason: g.revoke_reason ?? terms.data?.revoke_reason }), data: { "data-ended": "" } } : undefined}
          why={why ? { text: why.text, who: why.who } : undefined}
          say={why ? why.say : undefined}
          clamp
        />
        <PausedNote perm={perm} dir={dir} />

        {/* Ending within two days, on something you use: one note with the way to ask for longer. */}
        {holder && soon && (
          <div className="hnote" data-ending={g.grant_id}>
            <span className="lead" aria-hidden="true">
              <Icon name={kindIcon(g.connector)} />
            </span>
            <span className="t">
              <span className="t1">
                <b>{lasting.text}</b>
              </span>
              <span className="t2">{pendingLonger ? `You asked for longer. ${first} decides.` : `${first} decides if you get longer`}</span>
            </span>
            {askLonger && !pendingLonger && (
              <button type="button" className="b sm" onClick={() => setChanging("longer")}>
                Ask for longer
              </button>
            )}
          </div>
        )}

        <section className="card rq-card pg-card" aria-label="What it covers" data-shares>
          {/* Which data first, a row per condition, as on the phones (D188). */}
          <div className="rq-rows rq-can">
            {searching && (g.search || query) && <Conditions id={g.grant_id} search={g.search} query={query} />}
            {limits.map((l, i) => {
              const [label, value] = limitRow(l, lists.kind);
              return <CardRow key={i} id={`limit-${g.grant_id}-${i}`} label={label} value={value} data={{ "data-condition": "" }} />;
            })}
          </div>
          {docWords && (
            <div className="rq-chips">
              <WhichDocuments query={docWords} />
            </div>
          )}
          {docWrite && (
            <div className="pp-doc">
              <DocChange template={g.template} params={g.params} />
            </div>
          )}
          <div className="rq-rows">
            {!perm.self && (
              <Link className="rq-row rq-who" to={paths.person(dir, other.id)} data-person-link>
                <span className="rq-tap">
                  <span className="rq-k">{dir === "out" ? "Shared with" : "From"}</span>
                  <span className="rq-v">
                    <Avatar id={other.id} name={other.display_name} />
                    <span className="rq-pn">
                      <b>{other.display_name}</b>
                      <small>@{other.handle}</small>
                    </span>
                    <Icon name="chevron" className="rq-chev" />
                  </span>
                </span>
              </Link>
            )}
            {/* When it started, a row of its own above Ends (D188). */}
            {g.valid_from && <CardRow id={`since-${g.grant_id}`} label="Started" value={capital(day(g.valid_from))} data={{ "data-since": "" }} />}
            <CardRow
              id={`ends-${g.grant_id}`}
              label={ended ? "Ended" : "Ends"}
              sub={!changeEnd && holder && askLonger && !soon ? (pendingLonger ? `Waiting for ${first}` : "Ask for longer") : undefined}
              value={<span className={soon ? "pg-soon" : ""} data-ends>{capital(lasting.text.replace(/^Ends /, ""))}</span>}
              onOpen={changeEnd ? () => setChanging("sooner") : holder && askLonger && !soon ? () => (pendingLonger ? navigate(paths.sent(pendingLonger)) : setChanging("longer")) : undefined}
              data={{ ...(changeEnd ? { "data-permission-length": "" } : {}), ...(pendingLonger ? { "data-permission-extension": pendingLonger } : {}) }}
            />
            <CardRow
              id={`parts-${g.grant_id}`}
              label={mutation ? "Does" : "Includes"}
              value={mutation ? action : includes}
              onOpen={changeParts ? () => setChanging("parts") : undefined}
              data={{ "data-includes": "" }}
            />
            {ownAccounts.length > 0 && (
              <CardRow
                id={`acct-${g.grant_id}`}
                label={ownAccounts.length > 1 ? "Connectors" : "Connector"}
                value={<AccountsLine accounts={ownAccounts} />}
                inline
                open={editAccounts}
                onToggle={editable ? () => setEditAccounts((v) => !v) : undefined}
                data={{ "data-accounts": "" }}
              >
                <PermissionAccounts perm={perm} connections={data.data.connections} mutation={mutation} embedded />
              </CardRow>
            )}
            {results &&
              (holder || perm.self || !changeReview ? (
                <CardRow id={`results-${g.grant_id}`} label="Results" value={<span data-results>{results.text}</span>} data={{}} />
              ) : (
                <SwitchRow
                  label={mutation ? "Confirm each one" : "Check each result first"}
                  sub={mutation ? "You see the exact action and confirm it each time" : `${first} gets nothing until you OK it`}
                  checked={!!results.icon}
                  onChange={(on) => on && setChanging("review")}
                  data={{ "data-permission-results": "" }}
                  info={mutation ? undefined : CHECK_EACH_INFO}
                />
              ))}
            {g.connector.includes("mail") && !mutation && g.attachment_downloads && <CardRow id={`att-${g.grant_id}`} label="Attachments" value="Can be downloaded" />}
          </div>
        </section>

        {dir === "in" && !ended && perm.self && (
          // Your own agents are set on your own data per account and kind of data (D187), on each agent's page.
          <section className="pg-sec pp-assist" aria-labelledby="h-agents" data-perm-assistants="own">
            <div className="hsh">
              <h2 id="h-agents">Your agents</h2>
            </div>
            <p className="pg-foot aa-foot">
              Which of your agents may use your {kindLower(g)} is set on each agent’s page, account by account, for this and every other permission of yours. <Link to={paths.agents()}>Agents</Link>
            </p>
          </section>
        )}
        {dir === "in" && !ended && !perm.self && (
          <YourAssistants grantId={g.grant_id} owner={first} thing={kindLower(g)} assistants={assistants} brands={new Map((credentials.data ?? []).map((c) => [c.id, brandOfAgent(c)] as const))} loading={terms.loading && !terms.data} />
        )}

        <section className="pg-sec">
          <div className="hsh">
            <h2>{dir === "out" && !perm.self ? `${possessive(first)} recent use` : "Recent use"}</h2>
          </div>
          <RecentUses
            role={dir === "out" ? "owner" : "requester"}
            grant={g.grant_id}
            template={g.template}
            icon={kindIcon(g.connector)}
            nameOf={(e) => (e.credential_id && names.get(e.credential_id)) || "Your agent"}
          />
          <Link className="lnk ps-act" to={paths.activity() + "?grant=" + g.grant_id + (dir === "in" ? "&role=requester" : "")}>
            All activity on this
            <Icon name="chevron" />
          </Link>
        </section>

        {!ended && (
          <MainAction
            label={dir === "out" ? "End access" : "Stop using this"}
            line={dir === "out" ? `${first} loses this straight away. Your account stays connected.` : "None of your agents can use it after this."}
            onClick={() => setEnding([endTarget(perm)])}
            data={{ "data-end": "" }}
          />
        )}
      </div>
      <EndAccess perms={ending} dir={dir} onClose={() => setEnding(null)} onEnded={() => navigate(paths.list(dir))} />
      {changeParts && (
        <PartsDialog open={changing === "parts"} onClose={() => setChanging("")} grantId={g.grant_id} first={first} parts={editableParts} fields={g.returned_fields} />
      )}
      {changeEnd && <SoonerDialog open={changing === "sooner"} onClose={() => setChanging("")} grantId={g.grant_id} first={first} current={perm.ends} />}
      {changeReview && <ReviewDialog open={changing === "review"} onClose={() => setChanging("")} grantId={g.grant_id} action={mutation} />}
      {askLonger && !pendingLonger && (
        <LongerDialog open={changing === "longer"} onClose={() => setChanging("")} grantId={g.grant_id} first={first} maxDays={maxDays} />
      )}
    </div>
  );
}

/** "Used it today", "Used it Monday", "Never used": the same words as Home and Agents. */
function usedIt(at: string | null | undefined) {
  if (!at) return "Never used";
  const d = new Date(at);
  const now = new Date();
  if (sameDay(d, now)) return "Used it today";
  if (sameDay(d, new Date(now.getTime() - DAY))) return "Used it yesterday";
  if (now.getTime() - d.getTime() < 6 * DAY) return "Used it " + longWeekday(d);
  return "Used it " + day(d);
}

/** What each choice means here, in one plain line. */
function whyOf(state: string, owner: string) {
  if (state === "allowed") return "Uses it straight away.";
  if (state === "ask") return "You see what it would get and confirm each time.";
  if (state === "blocked") return owner ? `Its uses are stopped. ${owner} isn’t told or asked again.` : "Its uses are stopped until you allow it here again.";
  return "";
}

/** "calendar", "email", "documents": what a permission holds, after "your" or a name. */
const kindLower = (g: { connector: string }) => thingOf(g.connector);

/**
 * Your agents on someone else's permission: each one Allowed, Ask me or
 * Blocked, saved at once. Since D187 the choice is set on the person and
 * kind of data, so it covers every permission of it they give you, now and
 * later (the older `PUT /v1/grants/{id}/assistants/{credential}` sets that).
 */
function YourAssistants({
  grantId,
  owner,
  thing,
  assistants,
  brands,
  loading,
}: {
  grantId: string;
  owner: string;
  thing: string;
  assistants: AssistantOnPermission[] | null;
  /** Your agents' brands by credential ID, from their makers (D257). */
  brands: Map<string, AgentBrand | null>;
  loading: boolean;
}) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [list, setList] = useState(assistants);
  const [saving, setSaving] = useState("");
  useEffect(() => setList(assistants), [assistants]);
  const choose = (a: AssistantOnPermission, state: AgentAccessState) => {
    const name = assistantName(a);
    setSaving(a.credential_id);
    void submit
      .run(async () => {
        const g = await api<Grant>(`/v1/grants/${encodeURIComponent(grantId)}/assistants/${encodeURIComponent(a.credential_id)}`, "PUT", { state });
        setList(g.assistants ?? (list ?? []).map((x) => (x.credential_id === a.credential_id ? { ...x, state } : x)));
        toast(state === "allowed" ? `${name} uses it straight away.` : state === "ask" ? `${name} waits for you each time.` : `${name} is blocked from this.`);
        // Markers on People, the account's page and the agent's page follow.
        changed();
      })
      .finally(() => setSaving(""));
  };
  return (
    <section className="pg-sec pp-assist" aria-labelledby="h-agents" data-perm-assistants>
      <div className="hsh">
        <h2 id="h-agents">
          Your agents {list && list.length > 0 && <span className="c">{num(list.length)}</span>}
        </h2>
      </div>
      <FormError error={submit.error} />
      {list === null ? (
        loading ? <Loading /> : <p className="pp-none">Couldn’t load your agents. Refresh to try again.</p>
      ) : list.length ? (
        <div className="slist hcard">
          {list.map((a) => {
            const name = assistantName(a);
            const known = CHOICES.some((c) => c.state === a.state);
            return (
              <div className="hrow pg-agent" key={a.credential_id} data-state={a.state} aria-busy={saving === a.credential_id || undefined} data-perm-assistant={a.credential_id}>
                <span className="face">
                  <AgentFace brand={brands.get(a.credential_id) ?? brandOfClient(a.client_id)} color={colorFor(a.credential_id)} />
                </span>
                <span className="t">
                  <span className="t1">
                    <b>{name}</b>
                  </span>
                  <span className="t2" title={whyOf(a.state, owner)}>
                    {usedIt(a.last_used_at)}
                  </span>
                </span>
                {known ? (
                  // A native menu: a sheet on phones, a list on computers.
                  <label className={"pg-state " + a.state}>
                    <span className="sr-only">Whether {name} may use this</span>
                    <select value={a.state} disabled={submit.busy} onChange={(e) => choose(a, e.target.value as AgentAccessState)}>
                      {CHOICES.map((c) => (
                        <option key={c.state} value={c.state}>
                          {c.state === "ask" ? "Ask me first" : c.title}
                        </option>
                      ))}
                    </select>
                    <Icon name="chevron" />
                  </label>
                ) : (
                  // A setting this build does not know: shown as the service says it, never as another choice.
                  <span className="ypill">{a.state.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase())}</span>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="pp-none">No agent is connected yet.</p>
      )}
      <p className="pg-foot aa-foot">
        For everything {owner || "they"} share{owner ? "s" : ""} with you of their {thing}, now and later. An agent you connect later starts as Allowed.
      </p>
    </section>
  );
}
