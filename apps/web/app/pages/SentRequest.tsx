// A request you sent, on its own page under You use, in the permission page
// layout (PermLayout.tsx, 2026-10-14): who it went to, "You asked to …",
// waiting for them since when, why your assistant asked; then what you asked
// for, how long and who decides, all read-only, and Withdraw. A request that
// was declined, withdrawn or expired keeps the same page without the action.
import { makerLabel } from "./request/who-sees";
import { useState } from "react";
import { api, APIError } from "../api";
import { DAY, day, firstName, kindIcon, possessive, templateSlug, weekday } from "../format";
import { approvedOutcome, busyOnly, docChangeLine, endedOutcome, isDocWrite, namedAsk, outcomeWords, type SentOutcome } from "../plain";
import { Link, navigate, paths } from "../router";
import { useLoad, useReady, useSession } from "../session";
import type { PermissionRequest, Setup, Template } from "../types";
import { colorFor, Dialog, FormError, Loading, Notice, useSubmit, useToast } from "../ui/bits";
import { limitWords } from "../ui/Scope";
import { isEmailSearch, searchQuery, WhichEmails } from "../ui/Search";
import { DocChange, docQuery, WhichDocuments } from "../ui/Docs";
import { thingOf } from "./assistants";
import { cachedDirection } from "./model";
import { Back } from "./Person";
import { kindOf } from "./preview";
import { dayWords, LimitChip, MainAction, NotLine, PartsFlow, PermHeader, PermSection, readParts, ResourceCard, TermRow, Terms } from "./PermLayout";

/** Red within two days, as an end date is. */
export const expiresSoon = (r: PermissionRequest) => new Date(r.expires_at).getTime() - Date.now() < 2 * DAY;

/** "Sun 10 Jan". */
const longDay = (d: Date) => `${weekday(d)} ${day(d)}`;

/**
 * How long was asked: the end the requester named ("Ends Sun 10 Jan"), the
 * owner's choice when the request left it to them, or, for a template that
 * asks for a number of days, the end those days reach from when it was sent.
 */
export function askedFor(r: PermissionRequest, first: string) {
  if (r.owner_chooses_expiry) return r.requested_expires_at ? "Ends " + longDay(new Date(r.requested_expires_at)) : `${first} chooses how long`;
  if (!r.requested_validity_days) return "One use";
  return "Ends " + longDay(new Date(new Date(r.created_at).getTime() + r.requested_validity_days * DAY));
}

/**
 * What a request asks for, read-only: the resource, its filter chips, one
 * check row per part asked and one muted line for the rest. `owner` is the
 * owner's first name on a request you sent, or null for your own data;
 * `decider` confirms each send or add.
 */
export function AskedForCard({ r, template, setup, owner, decider }: { r: PermissionRequest; template: Template; setup: Setup | null; owner: string | null; decider: string }) {
  const mutation = template.effect === "mutation";
  const busy = busyOnly(r.template_ref, r.params, r.scope);
  const all = (template.returned_fields ?? []).filter((f) => !busy || ["time", "status"].includes(f));
  const kind = kindOf(r.connector_slug, template.name ?? r.template_name, all, busy, r.template_ref);
  const query = searchQuery(r.template_ref, r.params);
  const docWords = docQuery(r.template_ref, r.params);
  const docWrite = isDocWrite(r.template_ref);
  const searching = isEmailSearch(r.template_ref) && !!(r.search || query);
  // The limits other than a search, which has its own chips: calendars, a range, recipients.
  const limits =
    isEmailSearch(r.template_ref) || docWords || docWrite
      ? []
      : limitWords(
          { connector: r.connector_slug, template: r.template_name, ref: r.template_ref, effect: template.effect, params: r.params, fields: all, window: r.requested_data_window, scope: r.scope },
          setup,
        );
  const many = ["email.send_to", "calendar.write"].includes(templateSlug(r.template_ref));
  const action = docWrite
    ? docChangeLine(r.template_ref)
    : many
      ? kind === "email"
        ? `Send emails, each one confirmed by ${decider} first`
        : `Add events, each one confirmed by ${decider} first`
      : kind === "email"
        ? "Send one email"
        : kind === "event" || kind === "availability"
          ? "Add one event"
          : "Make one change";
  const parts = readParts(kind, all, owner ? owner + " is" : "you’re");
  return (
    <ResourceCard
      icon={kindIcon(r.connector_slug)}
      name={owner ? `${possessive(owner)} ${thingOf(r.connector_slug)}` : `Your ${thingOf(r.connector_slug)}`}
      chips={
        searching || docWords || limits.length ? (
          <>
            {searching && <WhichEmails search={r.search} query={query} />}
            {docWords && <WhichDocuments query={docWords} />}
            {limits.map((l, i) => (
              <LimitChip key={i} icon={l.icon} text={l.text} />
            ))}
          </>
        ) : undefined
      }
      data={{ "data-included": "" }}
    >
      {docWrite && (
        <div className="pp-doc">
          <DocChange template={r.template_ref} params={r.params} />
        </div>
      )}
      <PartsFlow items={mutation ? [{ label: action, key: "action" }] : parts.rows.map((label) => ({ label }))} />
      {!mutation && <NotLine word="Not asked" items={parts.left} />}
    </ResourceCard>
  );
}

export function SentRequestPage({ id }: { id: string }) {
  const { version } = useSession();
  const { me } = useReady();
  const data = useLoad(() => cachedDirection("in", version), [version]);
  const listed = data.data?.waiting.find((r) => r.id === id);
  // Beyond the loaded list (over a thousand), the request is read on its own.
  const lookup = !!data.data && !listed;
  const direct = useLoad(
    async (): Promise<{ request?: PermissionRequest; outcome?: SentOutcome; name?: string } | undefined> => {
      if (!lookup) return undefined;
      try {
        const r = await api<PermissionRequest>("/v1/requests/" + encodeURIComponent(id), "GET", undefined, { expected: [403, 404, 410, 422] });
        const outcome = endedOutcome(r, me.id);
        // A declined, withdrawn or expired request of yours keeps its page, without Withdraw.
        if (outcome && outcome.kind !== "gone" && outcome.kind !== "approved") return { request: r, outcome, name: firstName(r.owner.display_name) };
        return outcome ? { outcome, name: outcome.kind === "gone" ? undefined : firstName(r.owner.display_name) } : { request: r };
      } catch (e) {
        // Withdrawn by someone else's hand or never yours: not waiting. An approved one is a permission now.
        if (e instanceof APIError && [403, 404, 410, 422].includes(e.status)) return { outcome: approvedOutcome(e) };
        throw e;
      }
    },
    [id, lookup],
  );
  if (!data.data) return <div className="narrow wide">{data.error ? <Notice tone="error">{data.error}</Notice> : <Loading />}</div>;
  const request = listed ?? direct.data?.request;
  if (!request) {
    const outcome = direct.data?.outcome;
    // The person who approved it, when the permission is already in the loaded list.
    const owner = outcome?.kind === "approved" ? data.data.perms.find((p) => p.g.grant_id === outcome.grantId)?.person : undefined;
    return (
      <div className="narrow wide detail">
        <Back dir="in" />
        {direct.error ? (
          <Notice tone="error">{direct.error}</Notice>
        ) : !outcome ? (
          <Loading />
        ) : outcome.kind === "gone" ? (
          <Notice>This request is no longer waiting.</Notice>
        ) : (
          <SentOutcomeCard outcome={outcome} name={direct.data?.name ?? (owner && firstName(owner.display_name))} />
        )}
      </div>
    );
  }
  // Their person page exists when they share something with you.
  const sharer = data.data.people.some((p) => p.person.id === request.owner.id && p.live.length > 0);
  return (
    <div className="narrow wide detail">
      <Back dir="in" />
      <SentRequest r={request} linked={sharer} outcome={listed ? undefined : direct.data?.outcome} />
    </div>
  );
}

/** A sent request that became a permission (with a link to it), or is otherwise no longer known. */
function SentOutcomeCard({ outcome, name }: { outcome: SentOutcome; name?: string }) {
  const { title, line } = outcomeWords(outcome, name);
  return (
    <div className="pp perm-page sent-page" data-sent-outcome={outcome.kind}>
      <header className="pp-head">
        <div className="pp-t">
          <h1 className="pp-title">{title}</h1>
          <p className="pp-status" data-tone={outcome.kind === "approved" && outcome.live ? "live" : "ended"}>
            <i className="pp-dot" aria-hidden="true" />
            <span>{line}</span>
          </p>
        </div>
      </header>
      {outcome.kind === "approved" && (
        <p>
          <Link className="b" to={paths.permission("in", outcome.grantId)} data-approved-link>
            See the permission
          </Link>
        </p>
      )}
    </div>
  );
}

function SentRequest({ r, linked, outcome }: { r: PermissionRequest; linked: boolean; outcome?: SentOutcome }) {
  const { setup, me } = useReady();
  const { changed } = useSession();
  const toast = useToast();
  const submit = useSubmit();
  const [confirming, setConfirming] = useState(false);
  const template = useLoad(() => api<Template>("/v1/templates/" + encodeURIComponent(r.template_ref)), [r.template_ref]);
  const owner = r.owner;
  const first = firstName(owner.display_name);
  const t = template.data;
  const ended = outcome ? outcomeWords(outcome, first) : null;

  const withdraw = () =>
    void submit.run(async () => {
      await api("/v1/requests/" + r.id + "/withdraw", "POST", {});
      toast("Request withdrawn.");
      setConfirming(false);
      changed();
      navigate(paths.list("in"));
    });

  return (
    <div className="pp perm-page sent-page" data-sent-page={r.id} data-sent-outcome={outcome?.kind}>
      <PermHeader
        person={{
          id: owner.id,
          name: owner.display_name,
          handle: owner.handle,
          to: linked ? paths.person("in", owner.id) : undefined,
          label: `${owner.display_name}, @${owner.handle}: everything they share with you`,
        }}
        title={`You asked to ${namedAsk(r, first)}`}
        status={
          ended
            ? { tone: "ended", text: ended.title + (r.decided_at ? " " + day(r.decided_at) : outcome?.kind === "expired" ? " " + day(r.expires_at) : "") }
            : r.owner_status === "invited"
              ? { tone: "wait", text: `Invited by email · asked ${dayWords(r.created_at)}`, data: { "data-sent": "", "data-invited": "" } }
              : { tone: "wait", text: `Waiting for ${first} · asked ${dayWords(r.created_at)}`, data: { "data-sent": "" } }
        }
        note={
          ended ? (
            <p className="pp-note">{ended.line}</p>
          ) : r.owner_status === "invited" ? (
            <p className="pp-note" data-invited-note>
              {first} doesn’t have an account yet. They were emailed this request and can answer from the email.
            </p>
          ) : undefined
        }
        why={r.purpose ? { text: r.purpose, color: colorFor(me.id), who: `${[r.agent_name || "Your agent", makerLabel(r.agent_maker)].filter(Boolean).join(" ")} asked · ${dayWords(r.created_at)}` } : null}
      />

      {!t ? (
        template.error ? <Notice tone="error">{template.error}</Notice> : <Loading />
      ) : (
        <>
          <PermSection id="h-sees" className="perm-sees" title="What you asked for">
            <AskedForCard r={r} template={t} setup={setup} owner={first} decider={first} />
          </PermSection>
          <Terms>
            <TermRow label="Access" value={<span data-asked-for>{askedFor(r, first)}</span>} />
            <TermRow label="Results" value={`${first} decides`} />
          </Terms>
        </>
      )}

      {!outcome && <MainAction label="Withdraw" line={`${first} stops seeing this request.`} onClick={() => setConfirming(true)} data={{ "data-withdraw": "" }} />}

      <Dialog title="Withdraw this request?" open={confirming} onClose={() => setConfirming(false)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            withdraw();
          }}
        >
          <p>{first} won’t be asked any more.</p>
          <FormError error={submit.error} />
          <div className="acts-row">
            <span className="sp" />
            <button type="button" className="b sm quiet" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button type="submit" className="b sm danger" disabled={submit.busy}>
              Withdraw request
            </button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
