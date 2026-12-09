// Results to check and actions to confirm, each on its own page laid out as a
// request (D176): who is waiting, what they would get or what their agent
// would do, shown at once, the permission it comes under, and the two
// choices by the deadline. Opening the page reads the content, which calls
// the provider again. The same page confirms one use by one of your own
// agents (Ask me, `yours`): then it is titled by the agent and names whose
// data it is. Someone else's has Report and Block, as their page does (D144).
// On your own data it says which tool is Ask each time, on which account,
// and its buttons say what it does: Don't send, Send email (D263).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { brand } from "../brand";
import { capital, DAY, firstName, kindIcon, kindOf, num, possessive, reviewConnector, templateName, templateSlug, when } from "../format";
import { decidedWords, isChange, reviewText } from "../plain";
import { useInbox } from "../App";
import { Link, navigate, paths } from "../router";
import { useReady } from "../session";
import type { ReviewChoiceOption, ReviewItem, ReviewSnapshot } from "../types";
import { Avatar, FormError, Loading, Notice, useSubmit, useToast } from "../ui/bits";
import { Icon } from "../ui/icons";
import { reviewAssistant, thingOf } from "./assistants";
import { ActionContent, ReviewContent } from "./Records";
import { DecisionBar } from "./request/Decision";
import { RequestHead } from "./request/Head";
import { useLeaving } from "./RequestCard";
import { useRequestBlocking } from "./blocking";

/** A result to check, on its own page; deciding returns to the list. */
export function ReviewPage({ id }: { id: string }) {
  const inbox = useInbox();
  const review = inbox.reviews.find((r) => r.review_id === id);
  return (
    <div className="narrow wide detail">
      <Link className="back-lnk" to={paths.home()}>
        <Icon name="back" />
        Home
      </Link>
      {review ? (
        <ResultCard review={review} onDone={() => navigate(paths.home())} />
      ) : inbox.loaded || inbox.failed ? (
        <Notice>This is no longer waiting for you.</Notice>
      ) : (
        <Loading />
      )}
    </div>
  );
}

/** What a review's records are called: "2 emails", "3 busy times"; by its connector, not words in its id. */
function nounOf(template: string, connector: string): [string, string] {
  if (templateSlug(template) === "calendar.availability") return ["busy time", "busy times"];
  switch (kindOf(connector)) {
    case "calendar":
      return ["event", "events"];
    case "mail":
      return ["email", "emails"];
    case "document":
      return ["document", "documents"];
    case "location":
      return ["location", "locations"];
    default:
      return ["result", "results"];
  }
}

/** The content to check, read once when the page opens; how many records it has, and what they are called. */
function useSnapshot(r: ReviewItem, connector: string) {
  const [snapshot, setSnapshot] = useState<ReviewSnapshot | null>(null);
  const load = useSubmit();
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void load.run(async () => setSnapshot(await api<ReviewSnapshot>("/v1/reviews/" + r.review_id)));
  }, [r.review_id, load]);
  const content = snapshot?.content;
  const count = Array.isArray(content?.records) ? (content!.records as unknown[]).length : Array.isArray(content?.busy) ? (content!.busy as unknown[]).length : null;
  const [one, many] = nounOf(r.template, connector);
  const things = count === null ? "" : `${num(count)} ${count === 1 ? one : many}`;
  return { snapshot, error: load.error, count, one, many, things };
}

/** What doing it means, for a write: "Send an email as you". */
const doing = (template: string) => capital(reviewText(template, true).replace(/^wants to /, ""));

/** The words on a write's two buttons, by what it does: a change to an event (D261) says so. */
function writeWords(connector: string, template = "", content?: Record<string, unknown>): [string, string] {
  if (isChange(template)) return content?.delete === true ? ["Don’t delete", "Delete"] : ["Don’t change", "Change"];
  switch (kindOf(connector)) {
    case "mail":
      return ["Don’t send", "Send"];
    case "calendar":
      return ["Don’t add", "Add"];
    default:
      return ["Don’t do it", "Do it"];
  }
}

/** The card: what they would get or what the agent would do, then the permission it comes under. */
function Card({
  r,
  label,
  headline,
  connector,
  snapshot,
  error,
  permission,
  children,
}: {
  r: ReviewItem;
  label: string;
  headline: ReactNode;
  connector: string;
  snapshot: ReviewSnapshot | null;
  error: string;
  /** The permission it comes under; on your own data (D263), the account it is from instead. */
  permission: { to: string; text: string } | { from: string };
  children?: ReactNode;
}) {
  return (
    <section className="card rq-card rv-card" aria-labelledby={`rv-${r.review_id}`}>
      <div className="rq-ch">
        <span className="rq-ic" aria-hidden="true">
          <Icon name={kindIcon(connector)} />
        </span>
        <div className="rq-cht">
          <small>{label}</small>
          <h2 id={`rv-${r.review_id}`}>{headline}</h2>
        </div>
      </div>
      {snapshot ? (
        <div className="rv-items">
          {snapshot.attachment_download && (
            <p className="dc-note">
              <Icon name="file" /> They want this attachment file. We check it has not changed before it is released.{" "}
              <a href={"/v1/reviews/" + r.review_id + "/attachment"} target="_blank" rel="noopener">
                Download to review
              </a>
            </p>
          )}
          {snapshot.deferred_details ? (
            <p className="dc-note">
              <Icon name="lock" /> {snapshot.deferred_details} email bodies are not included here. Opening them needs a separate check.
            </p>
          ) : null}
          {children}
        </div>
      ) : error ? (
        <Notice tone="error">{error}</Notice>
      ) : (
        <Loading />
      )}
      {"from" in permission ? (
        permission.from && (
          <div className="rq-row" data-review-from>
            <span className="rq-k">From</span>
            <span className="rq-v">
              <span className="rq-vt">{permission.from}</span>
            </span>
          </div>
        )
      ) : (
        <div className="rq-row" data-review-permission>
          <Link className="rq-tap" to={permission.to}>
            <span className="rq-k">Permission</span>
            <span className="rq-v">
              <span className="rq-vt">{permission.text}</span>
              <Icon name="chevron" className="rq-chev" />
            </span>
          </Link>
        </div>
      )}
    </section>
  );
}

/** Labels one selectable account/destination choice in the review picker. */
function reviewChoiceLabel(option: ReviewChoiceOption, singleAccount: boolean): string {
  if (!option.destination && !option.destination_id) return option.account;
  const name = option.destination || option.destination_id || "";
  const suffix = option.primary ? " (Default)" : "";
  return singleAccount ? `${name}${suffix}` : `${option.account} — ${name}${suffix}`;
}

/** The deadline, then the two choices, the same size. */
function Decide({
  r,
  busy,
  approveDisabled = false,
  error,
  no,
  yes,
  onDecide,
}: {
  r: ReviewItem;
  busy: boolean;
  approveDisabled?: boolean;
  error: string;
  no: string;
  yes: string;
  onDecide: (approve: boolean) => void;
}) {
  const soon = new Date(r.expires_at).getTime() - Date.now() < 2 * DAY;
  return (
    <DecisionBar look="b">
      <p className={"rq-due" + (soon ? " soon" : "")} data-due>
        <Icon name="clock" />
        Waits until {when(r.expires_at)}
      </p>
      <FormError error={error} />
      <div className="acts pair">
        <button type="button" className="b tint" data-decide="reject" onClick={() => onDecide(false)} disabled={busy}>
          {no}
        </button>
        <button type="button" className="b primary" data-decide="approve" onClick={() => onDecide(true)} disabled={busy || approveDisabled}>
          {yes}
        </button>
      </div>
    </DecisionBar>
  );
}

/** Results to check or an action to confirm for someone else's agent, from your account. */
export function ResultCard({ review: r, onDone }: { review: ReviewItem; onDone?: () => void }) {
  if (r.yours) return <YoursCard review={r} onDone={onDone} />;
  return <OwnerCard review={r} onDone={onDone} />;
}

function OwnerCard({ review: r, onDone }: { review: ReviewItem; onDone?: () => void }) {
  const { setup } = useReady();
  const toast = useToast();
  const { leaving, leave } = useLeaving();
  const submit = useSubmit();
  const inbox = useInbox();
  const mutation = r.effect === "mutation";
  const name = r.requester?.display_name || "Someone";
  const first = firstName(name);
  const connector = reviewConnector(r, setup);
  const { snapshot, error, count, many, things } = useSnapshot(r, connector);
  // A report names the permission it comes under, so the server reports its holder with what they hold.
  const blocking = useRequestBlocking(r.requester ? { name, handle: r.requester.handle, requestId: r.grant_id } : null, first);

  const decide = (approve: boolean) =>
    void submit.run(async () => {
      const answer = await api<{ status?: string }>("/v1/reviews/" + r.review_id, "POST", { approve });
      inbox.settle(r.review_id);
      toast(approve ? (mutation ? decidedWords(answer?.status, "Approved. It runs now.") : `Sent to ${first}.`) : mutation ? "Not done." : "Not sent. Nothing was shared.", approve ? "happy" : "down");
      leave(approve, "");
      onDone?.();
    });

  const [no, yes] = mutation ? writeWords(connector, r.template, snapshot?.content) : ["Don’t send", `Send to ${first}`];
  return (
    <article className={"rq rv5" + (leaving ? (leaving.ok ? " sail" : " sink") : "")} data-review={r.review_id} aria-label={`${mutation ? "Action to confirm" : "Results to check"}: ${templateName(setup, r.template)}`}>
      <RequestHead
        title={mutation ? `${first} ${reviewText(r.template, true)}` : `${first} is waiting for your ${many}`}
        person={r.requester ? { id: r.requester.id, name, handle: r.requester.handle, to: paths.person("out", r.requester.id), label: `${name}, @${r.requester.handle}` } : null}
        why={r.purpose ? { text: r.purpose, who: `What ${possessive(first)} agent said` } : null}
        say={r.requester ? { id: r.requester.id } : undefined}
        more={blocking.menu}
      />
      <Card
        r={r}
        label={mutation ? `What ${possessive(first)} agent would do` : `What ${first} would get`}
        headline={mutation ? doing(r.template) : count === null ? `Your ${many}` : count === 0 ? `No ${many}` : <b>{things}</b>}
        connector={connector}
        snapshot={snapshot}
        error={error}
        permission={{ to: paths.permission("out", r.grant_id), text: templateName(setup, r.template) + (r.account ? ` · ${r.account}` : "") }}
      >
        {snapshot &&
          (mutation ? (
            <ActionContent
              content={snapshot.content}
              bindings={snapshot.bindings}
              template={snapshot.template}
              setup={setup}
              attachmentHref={(i) => `/v1/reviews/${r.review_id}/attachments/${i}`}
            />
          ) : (
            <ReviewContent content={snapshot.content} template={snapshot.template} setup={setup} />
          ))}
      </Card>
      <p className="rv-next" data-review-why>
        <Icon name="status" />
        {mutation
          ? `You chose to confirm each one first. Nothing happens until you do; then ${possessive(first)} agent does exactly this${snapshot?.account ? `, from ${snapshot.account}` : ""}.`
          : `You chose to check each result first. Nothing is shared until you send it; then ${first} gets exactly ${count === 1 ? "this" : "these"}, nothing more.`}
      </p>
      <Decide r={r} busy={submit.busy || !!leaving || !snapshot} error={submit.error} no={no} yes={yes} onDecide={decide} />
      {blocking.foot}
      {blocking.dialogs}
    </article>
  );
}

/**
 * One use by one of your own agents, held because you set it to Ask me on a
 * permission you hold: what it would get or do, in whose data and from which
 * permission, and Don't give or Give. When the owner also checks results,
 * giving passes them to the owner, who decides last.
 */
function YoursCard({ review: r, onDone }: { review: ReviewItem; onDone?: () => void }) {
  const { setup, me } = useReady();
  const toast = useToast();
  const { leaving, leave } = useLeaving();
  const submit = useSubmit();
  const inbox = useInbox();
  const mutation = r.effect === "mutation";
  const connector = reviewConnector(r, setup);
  const owner = r.owner;
  const mine = !!owner && owner.id === me.id;
  const who = reviewAssistant(r);
  const assistant = who.name === "Your agent" ? "your agent" : who.name;
  const ownerFirst = owner ? firstName(owner.display_name) : "";
  const { snapshot, error, count, many, things } = useSnapshot(r, connector);
  const choices = snapshot?.choices && snapshot.choices.options.length > 1 ? snapshot.choices : null;
  const [pickedIndex, setPickedIndex] = useState<number | null>(null);
  const initializedChoices = useRef(false);
  useEffect(() => {
    if (!choices || initializedChoices.current) return;
    initializedChoices.current = true;
    setPickedIndex(choices.default_index ?? null);
  }, [choices]);
  const selectedChoice = choices && pickedIndex !== null ? choices.options[pickedIndex] ?? null : null;
  const singleChoiceAccount = choices ? new Set(choices.options.map((o) => o.account_id)).size === 1 : false;
  const whose = owner && !mine ? possessive(owner.display_name) : "your";
  // On your own data: the tool set to Ask each time (D263).
  const because = r.asked_because ?? null;

  const decide = (approve: boolean) =>
    void submit.run(async () => {
      const payload: { approve: boolean; account?: string; destination?: string } = { approve };
      if (approve && selectedChoice) {
        payload.account = selectedChoice.account_id;
        if (selectedChoice.destination_id) payload.destination = selectedChoice.destination_id;
      }
      const answer = await api<{ status?: string }>("/v1/reviews/" + r.review_id, "POST", payload);
      inbox.settle(r.review_id);
      // The owner also checks this one: it now waits for them.
      const passed = approve && answer?.status === "pending_review";
      toast(!approve ? "Not given. Nothing was shared." : passed ? `Confirmed. ${ownerFirst || "The owner"} checks it next.` : mutation ? decidedWords(answer?.status, "Confirmed. It runs now.") : "Given to " + assistant + ".", approve ? "happy" : "down");
      leave(approve, "");
      onDone?.();
    });

  return (
    <article className={"rq rv5 rv-yours" + (leaving ? (leaving.ok ? " sail" : " sink") : "")} data-review={r.review_id} data-yours aria-label={`Confirm one use by ${assistant}`}>
      <RequestHead
        title={capital(mutation ? `${assistant} ${reviewText(r.template, true).replace(/ as you$/, owner && !mine ? ` from ${whose} account` : " as you")}` : `${assistant} is waiting for ${whose} ${many}`)}
        person={null}
        status={{
          text: (
            <span className="rv-in" data-review-whose>
              {owner && !mine ? (
                <>
                  <Avatar id={owner.id} name={owner.display_name} />
                  In <b>{possessive(owner.display_name)}</b> {thingOf(connector)}
                </>
              ) : (
                <>In your {thingOf(connector)}</>
              )}
              {!because && ", from a permission you use"}
            </span>
          ),
        }}
        why={r.purpose ? { text: r.purpose, who: `What ${who.name} said` } : null}
      />
      <Card
        r={r}
        label={mutation ? `What ${assistant} would do` : `What ${assistant} would get`}
        headline={mutation ? doing(r.template) : count === null ? `${capital(whose)} ${many}` : count === 0 ? `No ${many}` : <b>{things}</b>}
        connector={connector}
        snapshot={snapshot}
        error={error}
        permission={because ? { from: because.account ?? "" } : { to: paths.permission("in", r.grant_id), text: templateName(setup, r.template) }}
      >
        {snapshot &&
          (mutation ? (
            <ActionContent
              content={snapshot.content}
              bindings={snapshot.bindings}
              template={snapshot.template}
              setup={setup}
              attachmentHref={(i) => `/v1/reviews/${r.review_id}/attachments/${i}`}
            />
          ) : (
            <ReviewContent
              content={snapshot.content}
              template={snapshot.template}
              setup={setup}
              // Another person's document may not open for you: its raw link stays.
              openDocs={!owner || mine}
            />
          ))}
        {choices && (
          <div className="rq-row" data-review-choices>
            <label className="req-opt" style={{ width: "100%" }}>
              <span className="rq-k">{capital(choices.noun)}</span>
              <select
                name="review_choice"
                aria-label={capital(choices.noun)}
                value={pickedIndex === null ? "" : String(pickedIndex)}
                onChange={(e) => setPickedIndex(e.target.value === "" ? null : Number(e.target.value))}
                required
              >
                {choices.default_index === null && <option value="">Choose…</option>}
                {choices.options.map((opt, idx) => (
                  <option key={`${opt.account_id}:${opt.destination_id ?? ""}`} value={String(idx)}>
                    {reviewChoiceLabel(opt, singleChoiceAccount)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </Card>
      <p className="rv-next" data-review-why>
        <Icon name="status" />
        {because?.note ? (
          // Set to Auto, which asked rather than approve it (D264).
          <span data-review-auto>
            Asked because <b>{because.tool}</b> is set to Auto{because.account ? ` on ${because.account}` : ""} and {brand().name} wasn’t sure: {because.note}.{" "}
            <Link to={r.assistant_credential_id ? paths.assistant(r.assistant_credential_id) : paths.agents()}>Change</Link>
          </span>
        ) : because ? (
          <span>
            Asked because <b>{because.tool}</b> is set to Ask each time{because.account ? ` on ${because.account}` : ""}.{" "}
            <Link to={r.assistant_credential_id ? paths.assistant(r.assistant_credential_id) : paths.agents()}>Change</Link>
          </span>
        ) : (
          <span>
            {mutation ? `Nothing runs until you confirm it.` : `Nothing reaches ${assistant} until you give it.`} You asked to confirm each time {assistant} uses this.{" "}
            <Link to={paths.permission("in", r.grant_id)}>Change</Link>
          </span>
        )}
      </p>
      <Decide
        r={r}
        busy={submit.busy || !!leaving || !snapshot}
        approveDisabled={!!choices && selectedChoice === null}
        error={submit.error}
        no={because && mutation ? writeWords(connector, r.template, snapshot?.content)[0] : mutation ? "Don’t run" : "Don’t give"}
        yes={because && mutation ? because.tool : mutation ? "Confirm and run" : count ? `Give ${things}` : "Give these results"}
        onDecide={decide}
      />
    </article>
  );
}
