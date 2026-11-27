// Share links you made for people without an account, and links others sent
// you that your assistant can use.
import { brand } from "../brand";
import { capabilityOf } from "../catalog";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, apiPage, savedLinkError, withCursor, type Page } from "../api";
import { isConnected, useInbox } from "../App";
import { fieldLabel, full, paramsText, paramWindow, plural, serviceName, windowText } from "../format";
import { useLoad, useReady, useSession } from "../session";
import type { SavedLink, ShareLink, Template } from "../types";
import { Badge, Badges, copyText, Dialog, Empty, FormError, Loading, MoreMenu, Notice, Tile, useSubmit, useToast } from "../ui/bits";
import { savedLinkEnd, savedLinkName } from "../plain";
import { Icon } from "../ui/icons";
import { NicknameDialog } from "./dialogs";
import { Link, useLocation } from "../router";
import { cachedDirection } from "./model";
import { UntilBadge } from "./rows";

const linkState = (l: ShareLink) => (l.status === "active" && new Date(l.expires_at) < new Date() ? "expired" : l.status);
const opens = (l: ShareLink) => (l.max_uses ? `${l.use_count} of ${l.max_uses} opens used` : `Opened ${plural(l.use_count, "time")}`);
// The fragment never reaches a server, so the token stays out of access logs
// and out of the Referer of whatever the recipient opens next.
const shareUrl = (token: string) => `${location.origin}/app/share#${encodeURIComponent(token)}`;

export function LinksPage({ dir }: { dir: "out" | "in" }) {
  return dir === "out" ? <ShareLinks /> : <SavedLinks />;
}

const LINKS_PAGE = 50;

/** Share links a page at a time: `next` is the server's cursor, absent from an older server that sends them all. */
function usePagedLinks(path: string, enabled: boolean) {
  const first = useLoad(async () => (enabled ? apiPage<ShareLink>(path) : null), [path, enabled]);
  const [further, setFurther] = useState<Page<ShareLink> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setFurther(null), [first.data]);
  const page = further ?? first.data;
  const more = async () => {
    if (!page?.next || busy) return;
    setBusy(true);
    try {
      const r = await apiPage<ShareLink>(withCursor(path, page.next));
      setFurther({ items: [...page.items, ...r.items], next: r.next, total: null });
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { rows: page?.items, next: !!page?.next, more, busy, error: first.error || error };
}

function ShareLinks() {
  // Live links first; ended ones are history, loaded only on request.
  const live = usePagedLinks(`/v1/share-links?limit=${LINKS_PAGE}`, true);
  const [history, setHistory] = useState(false);
  const all = usePagedLinks(`/v1/share-links?include_inactive=true&limit=${LINKS_PAGE}`, history);
  // "Create a link" on You share opens the form straight away.
  const { search } = useLocation(); // Embassy (D40): the router knows the address on the server too.
  const [creating, setCreating] = useState(() => new URLSearchParams(search).has("new"));
  const [created, setCreated] = useState<{ token: string; link: ShareLink } | null>(null);
  const [open, setOpen] = useState<ShareLink | null>(null);
  const rows = (live.rows ?? []).filter((l) => linkState(l) === "active");
  const ended = (all.rows ?? []).filter((l) => linkState(l) !== "active");
  const item = (l: ShareLink) => {
    const state = linkState(l);
    return (
      <li className={"item noi lnk-item" + (state !== "active" ? " over" : "")} key={l.id} data-share-link={l.id}>
        <span className="lk-ic link" aria-hidden="true">
          <Icon name="link" />
        </span>
        <div className="m">
          <b>{l.label || l.template_name}</b>
          <Badges>
            <Badge>{l.template_name}</Badge>
            <Badge tone="q">{opens(l)}</Badge>
            <Badge tone="q">
              <code>{l.token_prefix}…</code>
            </Badge>
          </Badges>
        </div>
        <div className="rt">
          {state === "active" ? <UntilBadge ends={new Date(l.expires_at)} /> : <Badge tone="q">{state === "revoked" ? "Revoked" : "Ended"}</Badge>}
        </div>
        <div className="row-acts">
          <button type="button" className="b sm" onClick={() => setOpen(l)}>
            Details
          </button>
        </div>
      </li>
    );
  };
  return (
    <div className="narrow wide detail">
      {/* Your share links live on Your account (D168). */}
      <Link className="back-lnk" to="/app/account">
        <Icon name="back" />
        Your account
      </Link>
      <div className="pd">
        <div className="pd-h">
          <Tile icon="link" className="av xl tile-av" />
          <div className="t">
            <h1 className="nm">Share links</h1>
            <span className="sub">Anyone with a link can read what it covers until it ends or runs out of opens.</span>
          </div>
          <button type="button" className="b sm primary" onClick={() => setCreating(true)}>
            New share link
          </button>
        </div>
        {!live.rows ? (
          live.error ? <Notice tone="error">{live.error}</Notice> : <Loading />
        ) : rows.length ? (
          <div className="gcard open">
            <ul className="items">{rows.map(item)}</ul>
            {live.next && (
              <button type="button" className="grp-more" onClick={live.more} disabled={live.busy}>
                Show more links
              </button>
            )}
          </div>
        ) : (
          <Empty title="No active share links" icon="link">A share link lets someone without an account read one fixed slice of your data, a limited number of times.</Empty>
        )}
        {live.rows && (
          <div className="more-lnk">
            <button type="button" className="lnk" aria-expanded={history} onClick={() => setHistory(!history)} data-show-ended-links>
              {history ? "Hide ended links" : "Show ended links"}
            </button>
            {history &&
              (!all.rows ? (
                all.error ? <Notice tone="error">{all.error}</Notice> : <Loading />
              ) : ended.length ? (
                <div className="gcard open ended-links">
                  <ul className="items">{ended.map(item)}</ul>
                  {all.next && (
                    <button type="button" className="grp-more" onClick={all.more} disabled={all.busy}>
                      Show older links
                    </button>
                  )}
                </div>
              ) : all.next ? (
                <button type="button" className="lnk" onClick={all.more} disabled={all.busy}>
                  Show older links
                </button>
              ) : (
                <p className="none">No ended links.</p>
              ))}
          </div>
        )}
        <p className="note">Anyone holding a share link can open it, so treat it like a password. Revoke it here when you’re done.</p>
      </div>
      <NewShareLink open={creating} onClose={() => setCreating(false)} onCreated={(c) => (setCreating(false), setCreated(c))} />
      <Dialog title="Share link created" open={!!created} onClose={() => setCreated(null)}>
        {created && <Reveal created={created} onDone={() => setCreated(null)} />}
      </Dialog>
      <LinkDetails link={open} onClose={() => setOpen(null)} />
    </div>
  );
}

function Reveal({ created, onDone }: { created: { token: string; link: ShareLink }; onDone: () => void }) {
  const toast = useToast();
  const box = useRef<HTMLElement>(null);
  const url = shareUrl(created.token);
  const l = created.link;
  return (
    <div className="form">
      <p>Copy it now. We keep only a fingerprint of this link, so this is the one time it can be shown.</p>
      <div className="addr">
        <code id="share-url" ref={box}>
          {url}
        </code>
        <button type="button" className="b sm" onClick={async () => toast((await copyText(url, box.current)) ? "Share link copied." : "Selected. Copy it with your keyboard.")}>
          Copy link
        </button>
      </div>
      <p className="note">
        {l.max_uses ? plural(l.max_uses, "open") + " allowed" : "Unlimited opens"} · Expires {full(l.expires_at)}. You can revoke it at any time.
      </p>
      <div className="acts-row">
        <span className="sp" />
        <button type="button" className="b sm primary" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

// Only reads that complete with nobody watching; a mutation lets the holder
// act rather than look, which does not belong behind a link to a stranger.
// A location, or anything a phone answers, is never shared by link.
const MATCHES: [string, string][] = [
  ["subjects", "Subjects to match, one per line"],
  ["senders", "Senders to match, one per line"],
  ["recipients", "Addressees to match, one per line"],
];

function NewShareLink({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (c: { token: string; link: ShareLink }) => void }) {
  const { setup } = useReady();
  const { changed } = useSession();
  const inbox = useInbox();
  const submit = useSubmit();
  const accounts = inbox.connections.filter((a) => isConnected(a) && !a.backend?.startsWith("internal."));
  const templates = setup.catalog.flatMap((c) =>
    (c.templates ?? [])
      .filter((t) => t.effect !== "mutation" && c.category !== "location" && accounts.some((a) => a.connector_slug === c.slug))
      .map((t) => ({ ...t, slug: c.slug, connector: c.display_name })),
  );
  const [ref, setRef] = useState("");
  // One is always chosen while there is anything to share; the form shows only then.
  const chosen = (templates.find((t) => t.ref === ref) ?? templates[0])!;
  const create = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void submit.run(async () => {
      const fields = form.getAll("fields") as string[];
      if (!fields.length) throw Error("Tick at least one field to share.");
      // Every field here is text; a file would be none.
      const text = (name: string) => {
        const v = form.get(name);
        return typeof v === "string" ? v : "";
      };
      const lines = (name: string) => {
        const v = text(name).trim();
        return v ? { [name]: v.split("\n").map((x) => x.trim()).filter(Boolean) } : {};
      };
      const start = text("window_start");
      const takes = (name: string) => !!chosen.param_schema?.properties?.[name];
      const created = await api<{ token: string; link: ShareLink }>("/v1/share-links", "POST", {
        template: chosen.ref,
        params: {
          ...(start ? { window: { start: new Date(start).toISOString(), end: new Date(text("window_end")).toISOString() } } : {}),
          ...(takes("show_titles") ? { show_titles: form.get("show_titles") === "on" } : {}),
          ...(takes("query") ? { query: text("query").trim() } : {}),
          ...lines("subjects"),
          ...lines("senders"),
          ...lines("recipients"),
        },
        ...(form.get("calendar") ? { bindings: { calendars: [form.get("calendar")] } } : {}),
        connection_id: form.get("connection_id"),
        expires_in_hours: Number(form.get("expires_in_hours")),
        max_uses: Number(form.get("max_uses")),
        returned_fields: fields,
        label: form.get("label") || null,
      });
      changed();
      onCreated(created);
    });
  };
  return (
    <Dialog title="New share link" open={open} onClose={onClose} wide>
      {!templates.length ? (
        <div className="form">
          <p>Nothing can be shared by link yet. A share link covers only reads that need no approval each time. Connect an account first.</p>
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <form className="form" onSubmit={create} key={chosen.ref}>
          <p className="note">The link reads only the fields you tick, only from the account you choose, and only until it ends.</p>
          <label className="fld">
            <span>What it reads</span>
            <select name="template" value={chosen.ref} onChange={(e) => setRef(e.target.value)} required>
              {templates.map((t) => (
                <option key={t.ref} value={t.ref}>
                  {t.name} · {t.connector}
                </option>
              ))}
            </select>
          </label>
          <ShareBlock template={chosen} slug={chosen.slug} accounts={accounts.filter((a) => a.connector_slug === chosen.slug)} />
          <div className="fld-row">
            <label className="fld">
              <span>Ends after</span>
              <select name="expires_in_hours" defaultValue="24" required>
                <option value="1">1 hour</option>
                <option value="24">24 hours</option>
                <option value="168">7 days</option>
              </select>
            </label>
            <label className="fld">
              <span>Times it can be opened</span>
              <input name="max_uses" type="number" min={1} max={100} defaultValue={1} required />
            </label>
          </div>
          <label className="fld">
            <span>
              Label <span className="note">Optional, only you see it</span>
            </span>
            <input name="label" maxLength={200} />
          </label>
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="b sm primary" disabled={submit.busy}>
              Create link
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function ShareBlock({ template: t, slug, accounts }: { template: Template; slug: string; accounts: { id: string; external_account_label: string }[] }) {
  // The calendar a link reads, for a connector whose capability asks for one (Google Calendar).
  const calendarsOption = capabilityOf(t.ref)?.options?.find((o) => o.name === "calendars" && (!o.connectors || o.connectors.includes(slug)));
  const { setup } = useReady();
  return (
    <div className="share-block" data-for-template={t.ref}>
      <label className="fld">
        <span>Account</span>
        <select name="connection_id" required>
          {accounts.map((c) => (
            <option key={c.id} value={c.id}>
              {c.external_account_label}
            </option>
          ))}
        </select>
      </label>
      {!!t.param_schema?.properties?.query && (
        <label className="fld">
          <span>Search</span>
          <input name="query" maxLength={500} required />
        </label>
      )}
      {!!t.param_schema?.properties?.window && (
        <>
          <div className="fld-row">
            <label className="fld">
              <span>Start</span>
              <input type="datetime-local" name="window_start" required />
            </label>
            <label className="fld">
              <span>End</span>
              <input type="datetime-local" name="window_end" required />
            </label>
          </div>
          {!!t.param_schema?.properties?.show_titles && (
            <label className="inline-check">
              <input type="checkbox" name="show_titles" defaultChecked />
              Show event titles and details, not only busy times
            </label>
          )}
          {calendarsOption ? (
            <label className="fld">
              <span>{calendarsOption.label}</span>
              <input name="calendar" defaultValue={String((calendarsOption.default as string[] | undefined)?.[0] ?? "")} required />
            </label>
          ) : (
            MATCHES.filter(([name]) => t.param_schema?.properties?.[name]).map(([name, label]) => (
              <label className="fld" key={name}>
                <span>{label}</span>
                <textarea name={name} rows={2} />
              </label>
            ))
          )}
          <p className="note">Anyone holding this link can read the selected fields within these dates without another review.</p>
        </>
      )}
      <fieldset className="fld">
        <legend>Fields to share</legend>
        <div className="checks">
          {t.returned_fields.map((f) => (
            <label key={f} className="inline-check">
              <input type="checkbox" name="fields" value={f} defaultChecked />
              {fieldLabel(setup, f, slug)}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

function LinkDetails({ link: l, onClose }: { link: ShareLink | null; onClose: () => void }) {
  const { setup } = useReady();
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const revoke = () =>
    void submit.run(async () => {
      await api("/v1/share-links/" + l!.id + "/revoke", "POST", { reason: `Revoked from the ${brand().name} app` });
      toast("Share link revoked. Opening it will now be refused.");
      onClose();
      changed();
    });
  return (
    <Dialog title="Share link" open={!!l} onClose={onClose}>
      {l && (
        <>
          <dl className="box facts">
            <div>
              <dt>Label</dt>
              <dd>{l.label || "None"}</dd>
            </div>
            <div>
              <dt>Reads</dt>
              <dd>{l.template_name} · {serviceName(l.connector_slug)}</dd>
            </div>
            <div>
              <dt>Fields</dt>
              <dd>{l.returned_fields.length ? l.returned_fields.map((f) => fieldLabel(setup, f, l.connector_slug)).join(", ") : "Everything this read returns"}</dd>
            </div>
            <div>
              <dt>Dates</dt>
              <dd>{windowText(paramWindow(l.params, l.data_window))}</dd>
            </div>
            {paramsText(l.params).map((p) => (
              <div key={p}>
                <dt>Filter</dt>
                <dd>{p}</dd>
              </div>
            ))}
            <div>
              <dt>Opens</dt>
              <dd>{opens(l)} · last {l.last_used_at ? full(l.last_used_at) : "never"}</dd>
            </div>
            <div>
              <dt>Ends</dt>
              <dd>{full(l.expires_at)}</dd>
            </div>
            <div>
              <dt>Starts with</dt>
              <dd>
                <code>{l.token_prefix}…</code>
              </dd>
            </div>
            {l.revoked_at && (
              <div>
                <dt>Revoked</dt>
                <dd>
                  {full(l.revoked_at)}
                  {l.revoke_reason ? " · " + l.revoke_reason : ""}
                </dd>
              </div>
            )}
          </dl>
          <p className="note">The link was shown once, when it was created. If you lost it, revoke this one and make another.</p>
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={onClose}>
              Close
            </button>
            {linkState(l) === "active" && (
              <button type="button" className="b sm danger" onClick={revoke} disabled={submit.busy}>
                Revoke link
              </button>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}

function SavedLinks() {
  const { changed, version } = useSession();
  const toast = useToast();
  // Every page of saved links, from the same load as You use.
  const links = useLoad(async () => (await cachedDirection("in", version)).saved, []);
  const [adding, setAdding] = useState(false);
  const [nickname, setNickname] = useState<null | { kind: "link"; id: string; current: string }>(null);
  const [removing, setRemoving] = useState<SavedLink | null>(null);
  const add = useSubmit();
  const remove = useSubmit();
  // What is wrong with the link itself, shown beside its field.
  const [linkError, setLinkError] = useState("");
  const openAdd = (open: boolean) => {
    setAdding(open);
    setLinkError("");
    add.setError("");
  };
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setLinkError("");
    void add.run(async () => {
      try {
        await api("/v1/saved-links", "POST", { link: form.get("link"), nickname: form.get("nickname") || null });
      } catch (error) {
        const why = savedLinkError(error);
        if (!why) throw error;
        setLinkError(why);
        return;
      }
      setAdding(false);
      toast("Link saved. No data was read.");
      changed();
    });
  };
  const rows = links.data ?? [];
  return (
    <div className="narrow wide detail">
      {/* Links you saved live on Your account, beside your share links (D169). */}
      <Link className="back-lnk" to="/app/account">
        <Icon name="back" />
        Your account
      </Link>
      <div className="pd">
        <div className="pd-h">
          <Tile icon="link" className="av xl tile-av" />
          <div className="t">
            <h1 className="nm">Links you saved</h1>
            <span className="sub">Your agent can use these. The owner’s limits and end date still apply.</span>
          </div>
          <button type="button" className="b sm primary" onClick={() => openAdd(true)}>
            Add shared link
          </button>
        </div>
        {!links.data ? (
          links.error ? <Notice tone="error">{links.error}</Notice> : <Loading />
        ) : rows.length ? (
          <div className="gcard open">
            <ul className="items">
              {rows.map((l) => (
                <li className={"item noi lnk-item" + (l.status !== "active" ? " over" : "")} key={l.id} data-saved-link={l.id}>
                  <span className="lk-ic link" aria-hidden="true">
                    <Icon name="link" />
                  </span>
                  <div className="m">
                    <b>{l.nickname || savedLinkName(l)}</b>
                    <Badges>
                      {l.template_name && <Badge>{l.template_name}</Badge>}
                      <Badge tone="q">@{l.owner.handle}</Badge>
                      {l.remaining_uses !== null && <Badge tone="q">{plural(l.remaining_uses, "open")} left</Badge>}
                    </Badges>
                  </div>
                  <div className="rt">{l.status === "active" ? <UntilBadge ends={new Date(l.expires_at)} /> : <Badge tone="q">{savedLinkEnd(l)}</Badge>}</div>
                  <MoreMenu
                    label={"More for " + (l.nickname || savedLinkName(l))}
                    items={[
                      { label: "Nickname", onSelect: () => setNickname({ kind: "link", id: l.id, current: l.nickname || "" }) },
                      { label: "Remove", onSelect: () => setRemoving(l), danger: true },
                    ]}
                  />
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <Empty title="No saved links" icon="link">Add a link someone shared with you. Adding it does not open the data or extend its end date.</Empty>
        )}
      </div>
      <Dialog title="Add shared link" open={adding} onClose={() => openAdd(false)}>
        <form className="form" onSubmit={save}>
          <p>Save a share link from {brand().name} for your agent. The owner’s limits and end date still apply.</p>
          <label className="fld">
            <span>Shared link</span>
            <input
              name="link"
              type="text"
              required
              autoComplete="off"
              maxLength={2048}
              aria-invalid={linkError ? true : undefined}
              aria-describedby={linkError ? "saved-link-error" : undefined}
              onChange={() => linkError && setLinkError("")}
            />
          </label>
          {linkError && (
            <p className="fld-error" id="saved-link-error" role="alert" data-field-error="link">
              {linkError}
            </p>
          )}
          <label className="fld">
            <span>Nickname</span>
            <input name="nickname" maxLength={120} placeholder="Optional" />
          </label>
          <FormError error={add.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={() => openAdd(false)}>
              Cancel
            </button>
            <button type="submit" className="b sm primary" disabled={add.busy}>
              Save link
            </button>
          </div>
        </form>
      </Dialog>
      <Dialog title="Remove saved link" open={!!removing} onClose={() => setRemoving(null)}>
        <p>This removes the link from your account. It does not revoke the owner’s link for other people.</p>
        <FormError error={remove.error} />
        <div className="acts-row">
          <span className="sp" />
          <button type="button" className="b sm quiet" onClick={() => setRemoving(null)}>
            Cancel
          </button>
          <button
            type="button"
            className="b sm danger"
            disabled={remove.busy}
            onClick={() =>
              void remove.run(async () => {
                await api("/v1/saved-links/" + removing!.id, "DELETE");
                setRemoving(null);
                changed();
              })
            }
          >
            Remove
          </button>
        </div>
      </Dialog>
      <NicknameDialog target={nickname} onClose={() => setNickname(null)} />
    </div>
  );
}
