// The rows of the request card the owner sets on approval: when access ends,
// which parts it includes, whether each result or action waits for a check,
// the preview, the accounts, the service's own options and a note.
import { capital, day, DAY, fieldLabel, plural, possessive } from "../../format";
import { listWords } from "../PermLayout";
import { calendarName } from "../Records";
import { noun } from "../preview";
import { AccountChecklist } from "../accounts";
import { CardRow, CHECK_EACH_INFO, SwitchRow } from "./rows";
import { PreviewList } from "./read";
import { localDay, type EndChoice, type Sheet } from "./sheet";

export function CardTerms({ s }: { s: Sheet }) {
  const { r, mutation, located, docWrite, hasPreview, note, setNote, first, own, open } = s;
  return (
    <div className="rq-rows">
      {(mutation || located) && <FromRow s={s} />}
      <EndsRow s={s} />
      {!mutation && !located && <IncludesRow s={s} />}
      {!docWrite && <CheckRow s={s} />}
      {hasPreview && !own && <PreviewRow s={s} />}
      {!mutation && !located && <FromRow s={s} />}
      <Options s={s} />
      {/* No note to yourself on your own agent's request (D177). */}
      {!own && (
      <CardRow
        id={`note-${r.id}`}
        label={`Note to ${first}`}
        value={note.trim() || "Add a note"}
        inline
        open={open.is("note")}
        onToggle={() => open.toggle("note")}
        data={{ "data-note": "" }}
      >
        <textarea className="req-note" name="note" aria-label="Note" maxLength={280} rows={2} placeholder={`Anything ${first} should know`} value={note} onChange={(e) => setNote(e.target.value)} />
      </CardRow>
      )}
    </div>
  );
}

/** When access ends: what was asked, sooner, just once, or another date, never later than the ask (D167). */
function EndsRow({ s }: { s: Sheet }) {
  const { r, first, end, setEnd, endDay, setEndDay, endChoices, latest, lastsText, docWrite, scopedAction, kind, askedEnd, open } = s;
  if (endChoices.length < 2) return <CardRow id={`ends-${r.id}`} label="Ends" value={lastsText} data={{ "data-how-long": "" }} />;
  const now = Date.now();
  const words: Record<EndChoice, [string, string]> = {
    asked: [day(latest), askedEnd && latest.getTime() === askedEnd.getTime() ? `What ${first} asked` : plural(Math.round((latest.getTime() - now) / DAY), "day")],
    week: [day(new Date(now + 7 * DAY)), "A week"],
    tomorrow: ["Tomorrow", ""],
    once: [
      "Just once",
      docWrite ? "Only this change, then it ends" : scopedAction ? `Only this ${kind === "email" ? "message" : "event"}, then it ends` : "One use, then it ends",
    ],
    date: ["Another date", ""],
  };
  const close = () => open.set("long", false);
  return (
    <CardRow id={`ends-${r.id}`} label="Ends" value={<b>{lastsText}</b>} open={open.is("long")} onToggle={() => open.toggle("long")} onClose={close} data={{ "data-how-long": "" }}>
      <fieldset className="rq-choices" data-expiry>
        <legend className="sr-only">When does {possessive(first)} access end?</legend>
        {endChoices.map((c) => (
          <label key={c} className="rq-choice" data-end={c}>
            <span>
              <b>{words[c][0]}</b>
              {words[c][1] && <small>{words[c][1]}</small>}
            </span>
            {c === "date" && (
              <input
                type="date"
                name="expiry_day"
                aria-label="Access ends on"
                min={localDay(new Date(now + DAY))}
                max={localDay(latest)}
                value={endDay}
                onChange={(e) => {
                  setEndDay(e.target.value);
                  if (e.target.value) setEnd("date");
                }}
              />
            )}
            <input
              type="radio"
              name="expiry"
              value={c}
              checked={end === c}
              onChange={() => {
                setEnd(c);
                if (c !== "date") close();
              }}
            />
          </label>
        ))}
        <p className="rq-pop-note">Never later than what {first} asked.</p>
      </fieldset>
    </CardRow>
  );
}

/** The parts the read includes, each ticked to share; at least one stays. */
function IncludesRow({ s }: { s: Sheet }) {
  const { r, rows, extras, chosen, toggleAll, setup, their, notAsked, open } = s;
  const parts = [
    ...rows.filter((x) => x.asked && x.p.fields.length).map((x) => ({ label: x.p.label, fields: x.p.fields, on: x.on })),
    ...extras.map((f) => ({ label: fieldLabel(setup, f, r.connector_slug), fields: [f], on: chosen.includes(f) })),
  ];
  if (!parts.length) return null;
  const on = parts.filter((p) => p.on);
  const off = parts.filter((p) => !p.on);
  const value = !off.length
    ? "Everything"
    : !on.length
      ? "Nothing"
      : off.length <= on.length
        ? "Everything but " + listWords(off.map((p) => p.label.toLowerCase()))
        : listWords(on.map((p, i) => (i ? p.label.toLowerCase() : p.label)));
  return (
    <CardRow id={`parts-${r.id}`} label="Includes" value={value} open={open.is("parts")} onToggle={() => open.toggle("parts")} onClose={() => open.set("parts", false)} data={{ "data-includes": "" }}>
      <fieldset className="rq-ticks">
        <legend className="sr-only">What {their} gets</legend>
        {parts.map((p) => (
          <label key={p.label} className="rq-tick">
            {/* One tick per part: a message's plain and HTML bodies, or an
                event's start and end, are shared or left out together. */}
            <input type="checkbox" name="fields" value={p.fields.join(" ")} checked={p.on} onChange={(e) => toggleAll(p.fields, e.target.checked)} />
            <span>{p.label}</span>
          </label>
        ))}
        <p className="rq-pop-note">
          {capital(their)} gets only the ticked parts. Keep at least one.
          {notAsked.length > 0 && ` Not asked: ${listWords(notAsked)}.`}
        </p>
      </fieldset>
    </CardRow>
  );
}

/** Whether each result, or each later action, waits for the owner's check. */
function CheckRow({ s }: { s: Sheet }) {
  const { reviewed, choosable, guard, setPicked, mutation, scopedAction, kind, first, located } = s;
  if (!reviewed) return null;
  const thing = kind === "email" ? "message" : kind === "event" ? "event" : "one";
  if (scopedAction)
    return <SwitchRow label={`Confirm each ${thing}`} sub={`Each later ${thing} waits for your OK`} checked locked="Always" data={{ "data-results": "" }} />;
  const label = mutation ? "Confirm each one" : located ? "Check each time first" : "Check each result first";
  const sub = mutation ? "You see the exact action and confirm it each time" : `${first} gets nothing until you OK it`;
  // A read's check is explained beside it (D237); a write's line says what it does.
  const info = mutation ? undefined : { ...CHECK_EACH_INFO, title: label };
  if (!choosable) return <SwitchRow label={label} sub={sub} checked locked="Always" data={{ "data-results": "" }} info={info} />;
  return <SwitchRow label={label} sub={sub} name="guardrail" checked={guard === "true"} onChange={(v) => setPicked(v ? "true" : "false")} data={{ "data-results": "" }} info={info} />;
}

/** What the requester would receive if they asked now, opened in place. */
function PreviewRow({ s }: { s: Sheet }) {
  const { r, waiting, nothing, real, loaded, kind, open } = s;
  const value = waiting ? "Loading…" : nothing ? "Nothing yet" : real.length && loaded?.count != null ? plural(loaded.count, noun(kind)[0], noun(kind)[1]) : "Example";
  return (
    <CardRow id={`now-${r.id}`} label="Preview" value={value} inline open={open.is("preview")} onToggle={() => open.toggle("preview")} data={{ "data-preview-row": "" }}>
      <PreviewList s={s} />
    </CardRow>
  );
}

/** Which of the owner's accounts it comes from, when there is a choice or an action names one. */
function FromRow({ s }: { s: Sheet }) {
  const { r, accounts, several, device, accountOptions, chosenIds, setTicked, chosenAccount, setAccount, chosenDevices, everyCalendar, mutation, their, open } = s;
  if (!accounts.length) return null;
  const label = device ? "Asked of" : "From";
  const notes = (
    <>
      {/* A device calendar answers from the calendars chosen on that device, as the Apple app says. */}
      {chosenDevices.map((d) => (
        <p className="rq-note" key={d.id} data-device-calendar={d.id}>
          {d.external_account_label} answers from its own calendars each time they ask.
        </p>
      ))}
      {everyCalendar.map((c) => (
        <p className="rq-note" key={c.id} data-every-calendar={c.id}>
          Covers every calendar in {c.external_account_label}.
        </p>
      ))}
      {mutation && chosenDevices.length > 0 && <p className="rq-note" data-device-invites>Events are added without inviting anyone. Guests are listed in the event’s notes.</p>}
      {mutation && chosenIds.length > 1 && (
        <p className="rq-note" data-several-accounts-hint>
          With more than one account, {their} has to say which one to use each time.
        </p>
      )}
    </>
  );
  if (several)
    return (
      <>
        <CardRow
          id={`from-${r.id}`}
          label={label}
          value={chosenIds.length === accounts.length ? `All ${accounts.length} accounts` : listWords(accounts.filter((c) => chosenIds.includes(c.id)).map((c) => c.external_account_label)) || "None"}
          inline
          open={open.is("from")}
          onToggle={() => open.toggle("from")}
          data={{ "data-accounts-choice": "" }}
        >
          <AccountChecklist options={accountOptions} chosen={chosenIds} onChange={setTicked} legend="Accounts to share from" />
        </CardRow>
        {notes}
      </>
    );
  const one = accounts.find((c) => c.id === chosenAccount) ?? accounts[0]!;
  // Only a reads' single account goes without saying; an action names where it acts from.
  if (accounts.length < 2 && !mutation && !device) return notes;
  return (
    <>
      {accounts.length < 2 ? (
        <CardRow id={`from-${r.id}`} label={label} value={one.external_account_label} data={{ "data-accounts-choice": "", "data-account-one": one.id }} />
      ) : (
        <div className="rq-row" data-accounts-choice>
          <label className="rq-tap">
            <span className="rq-k">{label}</span>
            <select className="rq-select" name="connection_id" aria-label={device ? "Device that answers" : "Account to share from"} value={chosenAccount} onChange={(e) => setAccount(e.target.value)}>
              {accounts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.external_account_label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {notes}
    </>
  );
}

/** The service's own options: Google Calendar's calendars and invitations, email attachment downloads. */
function Options({ s }: { s: Sheet }) {
  const { r, googleCalendar, guarded, calendarList, calendarsOption, calendars, setCalendars, asksInvites, invitesOption, invites, setInvites, canAttach, attachOption, downloads, setDownloads, open } = s;
  return (
    <>
      {googleCalendar && guarded && (
        <CardRow id={`cal-${r.id}`} label={calendarsOption!.label} value={calendarList.map(calendarName).join(", ") || "None"} inline open={open.is("cal")} onToggle={() => open.toggle("cal")}>
          <label className="req-opt col">
            <span className="sr-only">{calendarsOption!.label}</span>
            <textarea name="calendars" aria-label={calendarsOption!.hint} value={calendars} onChange={(e) => setCalendars(e.target.value)} rows={1} required />
          </label>
        </CardRow>
      )}
      {asksInvites && (
        <CardRow
          id={`invites-${r.id}`}
          label={invitesOption!.label}
          value={invitesOption!.choices?.find((c) => c.value === invites)?.short ?? "Choose"}
          inline
          open={open.is("invites")}
          onToggle={() => open.toggle("invites")}
        >
          <label className="req-opt">
            <span>{invitesOption!.hint}</span>
            <select name="send_updates" value={invites} onChange={(e) => setInvites(e.target.value)} required>
              <option value="">Choose…</option>
              {invitesOption!.choices?.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        </CardRow>
      )}
      {canAttach && <SwitchRow label={attachOption!.label} sub={attachOption!.hint} name="attachment_downloads" checked={downloads} onChange={setDownloads} />}
    </>
  );
}
