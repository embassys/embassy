// One of your connectors, opened from its row on Home or Connectors
// (`/app/connections/accounts/<id>`, D172): the sign-in it belongs to (D156)
// and whether it works, what your agents may do with it (D263: each kind of
// data with its tools, Allowed, Ask each time or Blocked for all your agents,
// a read's time limit on it), who sees it, a link to its activity, and at the foot Rename (a
// location device), Refresh details, Disconnect for every service still
// connected on the sign-in, and Remove. The Apple and Android apps have the
// same page, in the same words.
import type { AgentAccessState, ToolOut, ToolState } from "@embassys/contracts";
import { brand, titled } from "../brand";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { isRevoked, needsReconnect } from "../App";
import { capability, DAY, kindIcon, plural, serviceName, when } from "../format";
import { Link, navigate, paths, useSearchParam } from "../router";
import { useGuest, useLoad, useReady, useSession } from "../session";
import { isBuiltIn, isLocationDevice, type Connection } from "../types";
import { Avatar, Loading, Notice, useSubmit, useToast } from "../ui/bits";
import { AccountTile } from "../ui/entities";
import { Icon } from "../ui/icons";
import { useAccountActions } from "./accountActions";
import { byRecent, cachedDirection, covers, endsWithin, type Perm } from "./model";
import { Status } from "./rows";
import { bySignIn, providerName } from "./signIns";
import { canLine } from "./People";
import { SearchWindowDialog, windowLine, windowWords } from "./searchWindow";
import { toolIcon, ToolDialog, toolStateWord } from "../ui/tools";

/** Back to where the page was opened: Shared with you, or Connectors. */
function Back() {
  const [from] = useSearchParam("from", "");
  const shared = from === "shared";
  return (
    <Link className="back-lnk" to={shared ? paths.list("in") : paths.connections()}>
      <Icon name="back" />
      {shared ? "Shared with you" : "Connectors"}
    </Link>
  );
}

/** What is wrong with the account, in the words its row uses: a status and, where it helps, a sentence. */
export function stateOf(c: Connection): { word: string; line: string } | null {
  const device = isLocationDevice(c.connector_slug);
  if (c.cleanup_pending) return { word: "Cleanup pending", line: "Access has stopped. Removing the connection at the provider is still pending." };
  if (c.status === "connected" && c.integration_disabled)
    return {
      word: "Off",
      line: `This server’s admin has turned ${c.connector_display_name} off. Nothing is read or sent through it until they turn it on again.`,
    };
  // An account's own end date is not shown: connected reads as connected.
  if (c.status === "connected") return null;
  if (device && needsReconnect(c)) return { word: "Not answering", line: `Open Embassys on ${c.external_account_label} to connect it again.` };
  if (needsReconnect(c)) return { word: "Sign in again", line: "Nothing new is shared until you sign in again." };
  return { word: "Disconnected", line: "" };
}

export function ConnectionPage({ id }: { id: string }) {
  const { setup } = useReady();
  const { version, changed } = useSession();
  // A guest has nothing that needs an account, refreshing its details included.
  const guest = useGuest();
  const toast = useToast();
  const act = useSubmit();
  // The permissions' load has every account, disconnected ones too, and who uses each.
  const data = useLoad(() => cachedDirection("out", version), [id]);
  const d = data.data;
  const c = d?.connections.find((x) => x.id === id);
  const actions = useAccountActions({ perms: d?.perms, onRemoved: () => navigate(paths.connections()) });
  const siblings = useMemo(() => (d && c ? bySignIn(d.connections).find((s) => s.services.some((x) => x.id === c.id))?.services ?? [c] : []), [d, c]);
  // Everyone else who can see some of it, the most recent first.
  const people = useMemo(() => {
    const by = new Map<string, { id: string; name: string; perms: Perm[]; lastUsed: number }>();
    for (const p of d?.perms ?? []) {
      if (p.self || p.state === "ended" || !siblings.some((x) => covers(p, x.id))) continue;
      const g = by.get(p.person.id) ?? { id: p.person.id, name: p.g.nickname || p.person.display_name, perms: [], lastUsed: 0 };
      g.perms.push(p);
      g.lastUsed = Math.max(g.lastUsed, p.g.last_used_at ? new Date(p.g.last_used_at).getTime() : 0);
      by.set(p.person.id, g);
    }
    return byRecent([...by.values()], (g) => g.name);
  }, [d, siblings]);
  const name = c ? providerName(c) : "";
  // The service whose time limit is being changed (D249).
  const [limiting, setLimiting] = useState<Connection | null>(null);
  useEffect(() => {
    if (c) document.title = titled(c.external_account_label || name);
  }, [c, name]);

  if (!d) return <div className="narrow wide detail">{data.error ? <><Back /><Notice tone="error">{data.error}</Notice></> : <Loading />}</div>;
  if (!c)
    return (
      <div className="narrow wide detail">
        <Back />
        <Notice>This account is no longer connected.</Notice>
      </div>
    );

  const builtIn = isBuiltIn(c.connector_slug);
  // A device answering location requests is connected in the app on it, so
  // the web renames or removes it but never connects or reconnects it.
  const device = isLocationDevice(c.connector_slug);
  const revoked = isRevoked(c);
  const state = stateOf(c);
  const canReconnect = !builtIn && !device && c.status !== "connected" && !c.cleanup_pending && setup.connectors.some((o) => o.slug === c.connector_slug);
  // Disconnect takes every service still connected on this sign-in.
  const live = siblings.filter((x) => !isRevoked(x));
  // Reconnect brings back every service on it that is not connected, this one first.
  const reconnectable = [c, ...siblings.filter((x) => x.id !== c.id && x.status !== "connected" && !x.cleanup_pending && setup.connectors.some((o) => o.slug === x.connector_slug))];
  const refresh = () =>
    void act.run(async () => {
      const r = await api<Connection>("/v1/connections/" + c.id + "/refresh", "POST", {});
      toast(
        r.status === "needs_reauth"
          ? "Reconnect this account to continue."
          : r.identity_unavailable
            ? "The provider did not share an account identity with the current permissions."
            : "Account details updated.",
      );
      changed();
    });
  // A server with tools (D263) sets them here; an older one lists what it gives and its time limits.
  const tooled = siblings.some((x) => x.tools?.length);
  const seeing = (x: Connection) => new Set(d.perms.filter((p) => !p.self && p.state !== "ended" && covers(p, x.id)).map((p) => p.person.id)).size;

  return (
    <div className="narrow wide detail">
      <Back />
      <div className="pd acct-page cn2" data-account-page={c.id}>
        <div className="pd-h">
          <AccountTile slug={c.connector_slug} name={c.connector_display_name} warn={!!state && !revoked} size="xl" />
          <div className="t">
            <h1 className="nm">{name}</h1>
            <span className="sub">{device ? "From " + c.external_account_label : c.external_account_label}</span>
            {state && (
              <span className="sub acct-state" data-account-state>
                <Status tone="amb">{state.word}</Status>
                {state.line && " " + state.line}
              </span>
            )}
          </div>
          {canReconnect && (
            <button type="button" className="b sm primary" onClick={() => actions.ask("reconnect", c, reconnectable)} data-account-reconnect>
              Reconnect
            </button>
          )}
        </div>

        {tooled && (
          <>
            {siblings
              .filter((x) => x.tools?.length && !isRevoked(x))
              .map((x) => (
                <ToolsSection key={x.id} connection={x} onLimit={() => setLimiting(x)} />
              ))}
            <p className="none tl-foot">Defaults for all your agents, including new ones. Override a single agent on its page.</p>
          </>
        )}

        {!tooled && (
        <section aria-labelledby="h-acct-gives">
          <div className="hsh">
            <h2 id="h-acct-gives">What it gives</h2>
          </div>
          <div className="slist hcard" data-account-services>
            {siblings.map((x) => {
              const kind = capability(x.connector_slug);
              const product = serviceName(x.connector_slug);
              const n = seeing(x);
              const bad = stateOf(x);
              const line = [!device && product !== kind && !product.endsWith(" " + kind) ? product : "", n ? plural(n, "person sees", "people see") + " some of it" : "Nobody sees it"].filter(Boolean).join(" · ");
              return (
                <Link className="hrow" key={x.id} to={paths.list("out") + "?account=" + encodeURIComponent(x.id)} data-service={x.id} aria-current={x.id === c.id ? "true" : undefined}>
                  <span className="lead soft" aria-hidden="true">
                    <Icon name={kindIcon(x.connector_slug)} />
                  </span>
                  <span className="t">
                    <span className="t1">
                      <b>{kind}</b>
                    </span>
                    <span className="t2">{line}</span>
                  </span>
                  {bad && <span className="ypill amb">{bad.word}</span>}
                  <Icon name="chevron" className="hchev" />
                </Link>
              );
            })}
          </div>
        </section>

        )}

        {!tooled && siblings.some((x) => x.search_window) && (
          <section aria-labelledby="h-acct-window">
            <div className="hsh">
              <h2 id="h-acct-window">Time limit</h2>
            </div>
            <div className="slist hcard" data-account-windows>
              {siblings
                .filter((x) => x.search_window)
                .map((x) => (
                  <div className="hrow" key={x.id} data-window-service={x.id}>
                    <span className="lead soft" aria-hidden="true">
                      <Icon name={kindIcon(x.connector_slug)} />
                    </span>
                    <span className="t">
                      <span className="t1">
                        <b>{capability(x.connector_slug)}</b>
                      </span>
                      <span className="t2" data-window-line>
                        {windowLine(x.search_window!)}
                      </span>
                    </span>
                    {!isRevoked(x) && (
                      <button type="button" className="b sm tint" onClick={() => setLimiting(x)} data-window-change={x.id}>
                        Change
                      </button>
                    )}
                  </div>
                ))}
            </div>
            <p className="none">Agents, yours included, see only what is inside it. One that asks for other dates waits for you to approve it.</p>
          </section>
        )}

        <section aria-labelledby="h-acct-users">
          <div className="hsh">
            <h2 id="h-acct-users">Who sees it</h2>
          </div>
          {people.length ? (
            <div className="slist hcard ylist" data-account-users>
              {people.map((g) => (
                <SeerRow key={g.id} id={g.id} name={g.name} perms={g.perms} />
              ))}
            </div>
          ) : (
            <p className="none">{tooled ? "No other people see this account." : "Nobody sees it. Your own agents can use it unless you set one to Ask me first or Blocked on its page."}</p>
          )}
        </section>

        <Link className="aa-used" to={paths.activity() + "?view=every&account=" + encodeURIComponent(siblings.map((x) => x.id).join(","))} data-account-activity>
          Activity on this account
          <Icon name="chevron" />
        </Link>

        {act.error && <Notice tone="error">{act.error}</Notice>}
        {builtIn ? (
          <p className="aa-foot">Part of your {brand().name} account.</p>
        ) : (
          <>
            {(device || (c.can_refresh_identity && !guest)) && (
              <div className="cn-acts">
                {device && (
                  <button type="button" className="b sm" onClick={() => actions.rename(c)} data-rename={c.id}>
                    Rename
                  </button>
                )}
                {!device && c.can_refresh_identity && !guest && (
                  <button type="button" className="b sm" onClick={refresh} disabled={act.busy} data-refresh={c.id}>
                    Refresh details
                  </button>
                )}
              </div>
            )}
            {/* At the foot: Disconnect takes the whole sign-in; with nothing left to disconnect, or a device, it goes from here. */}
            {!device && c.cleanup_pending ? (
              <button type="button" className="b sm" onClick={() => actions.ask("cleanup", c)} data-disconnect={c.id}>
                Retry cleanup
              </button>
            ) : !device && live.length > 0 ? (
              <button type="button" className="pp-end" onClick={() => actions.ask("disconnect", live.find((x) => x.id === c.id) ?? live[0]!, live)} data-disconnect={c.id}>
                Disconnect
              </button>
            ) : (
              <button type="button" className="pp-end" onClick={() => actions.ask("remove", c)} data-remove={c.id}>
                Remove
              </button>
            )}
          </>
        )}
      </div>
      {actions.dialogs}
      {limiting && <SearchWindowDialog connection={limiting} open onClose={() => setLimiting(null)} />}
    </div>
  );
}

/** Someone who sees some of it: what they can do with it, and one status. */
function SeerRow({ id, name, perms }: { id: string; name: string; perms: Perm[] }) {
  const { setup } = useReady();
  const first = perms.filter((x) => x.ends).sort((a, b) => a.ends!.getTime() - b.ends!.getTime())[0];
  const soon = !!first && endsWithin(first, 2 * DAY);
  const pill = perms.every((x) => x.g.once) ? "Just once" : first ? "Ends " + when(first.ends!) : "No end date";
  return (
    <Link className="hrow" to={paths.person("out", id)} data-account-person={id}>
      <span className="face">
        <Avatar id={id} name={name} />
      </span>
      <span className="t">
        <span className="t1">
          <b>{name}</b> {canLine(perms, setup)}
        </span>
      </span>
      <span className={"ypill" + (soon ? " soon" : "")}>{pill}</span>
    </Link>
  );
}

/** The built-in default a tool goes back to: Allowed for a read, Ask each time for a write. */
const builtIn = (tool: ToolOut): AgentAccessState => (tool.effect === "write" ? "ask" : "allowed");

/**
 * One kind of data on this account (D263): its name, then a row for each
 * tool with what all your agents get, which opens the choice. A read's
 * row says its time limit, changed from the same choice.
 */
function ToolsSection({ connection: x, onLimit }: { connection: Connection; onLimit: () => void }) {
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [open, setOpen] = useState<ToolOut | null>(null);
  const kind = capability(x.connector_slug);
  const bad = stateOf(x);
  const limit = (t: ToolOut) => (t.effect === "read" && x.search_window ? windowWords(x.search_window) : "");
  const close = () => {
    submit.setError("");
    setOpen(null);
  };
  const save = (tool: ToolOut, next: ToolState) =>
    void submit.run(async () => {
      // The built-in default is no setting at all.
      await api<Connection>(`/v1/connections/${encodeURIComponent(x.id)}/tools/${encodeURIComponent(tool.id)}`, "PUT", {
        state: next === builtIn(tool) ? null : next,
      });
      toast(`${tool.label}: ${toolStateWord(next)} for all your agents.`);
      setOpen(null);
      changed();
    });
  return (
    <section aria-labelledby={"h-tools-" + x.id} data-tools={x.id}>
      <div className="hsh">
        <h2 id={"h-tools-" + x.id}>
          {kind} {bad && <Status tone="amb">{bad.word}</Status>}
        </h2>
      </div>
      <div className="slist hcard tl-list">
        {x.tools!.map((t) => (
          <button type="button" className="hrow" key={t.id} onClick={() => setOpen(t)} data-tool={t.id} data-state={t.state}>
            <span className="lead soft" aria-hidden="true">
              <Icon name={toolIcon(t, x.connector_slug)} />
            </span>
            <span className="t">
              <span className="t1">
                <b>{t.label}</b>
              </span>
              {limit(t) && <span className="t2">{limit(t)}</span>}
            </span>
            <span className={"ypill tl-pill " + t.state}>{toolStateWord(t.state)}</span>
            <Icon name="chevron" className="hchev" />
          </button>
        ))}
      </div>
      {open && (
        <ToolDialog
          title={open.label}
          lede={`What all your agents may do on ${x.external_account_label}, new ones included. An agent you set apart on its page keeps its own.`}
          state={open.state}
          choices={open.choices}
          open
          busy={submit.busy}
          error={submit.error}
          onClose={close}
          onSave={(next) => save(open, next)}
        >
          {limit(open) && (
            <div className="tl-limit" data-tool-limit>
              <span>
                <b>Time limit</b>
                <small>{windowLine(x.search_window!)}</small>
              </span>
              <button
                type="button"
                className="b sm tint"
                onClick={() => {
                  close();
                  onLimit();
                }}
                data-window-change={x.id}
              >
                Change
              </button>
            </div>
          )}
        </ToolDialog>
      )}
    </section>
  );
}
