import { docOpens } from "../doc-text.ts";
import { connectorName } from "../presentation.ts";
import type { EventTime, ResultData, SharedRecord, View } from "../types.ts";
import { Icon } from "../ui/icons.tsx";
import { Row } from "./common.tsx";
import { DocText, OpenInDocs } from "./DocText.tsx";
import { describeTime, format, sizeLabel } from "./format.ts";

// A completed action, drawn as what it wrote: the event with its date, time,
// place, guests and notes, or the email with its recipients, subject and
// message, under a small receipt. The record comes from the result's _meta
// (see withOriginals); without it the card shows the receipt alone, as it did
// before 2026-10-09. Every value renders as a text node.

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const list = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];

export function ActionResult({data, view, kind, owner, openLink}: {data: ResultData; view?: View; kind: string; owner?: string; openLink?: (url: string) => void}) {
  if (kind.startsWith('documents.')) return <DocumentAction data={data} opens={docOpens(view?.can_open, 0)} kind={kind} owner={owner} openLink={openLink} />;
  const sent = kind === 'email.send';
  const whose = owner ? owner + '’s' : 'the owner’s';
  const written = data.written && typeof data.written === 'object' && !Array.isArray(data.written) ? data.written : undefined;
  if (!written) return <div class="receipt">
    <span class="receipt-icon"><Icon name={sent ? 'send' : 'calendar'} size={18} /></span>
    <div><h2>{sent ? 'Email sent' : 'Event created'}</h2>
      <p>{sent ? `Sent from ${whose} account with their approval.` : `Added to ${whose} calendar with their approval.`} You can continue in chat.</p></div>
  </div>;
  // The account is named only under a permission covering several.
  const account = text(written.account);
  return <>
    <p class="action-receipt">
      <span class="receipt-icon"><Icon name={sent ? 'send' : 'check'} size={14} /></span>
      <span><strong>{sent ? `Email sent from ${account || whose + ' account'}` : `Event added to ${account || whose + ' calendar'}`}</strong> with their approval.</span>
    </p>
    {sent ? <EmailRecord r={written} /> : <EventRecord r={written} />}
  </>;
}

function EventRecord({r}: {r: SharedRecord}) {
  const time = r.time && typeof r.time === 'object' ? r.time as EventTime : undefined;
  // The tile shows the day in the event's own zone, like its time line.
  const allDay = time?.kind === 'all_day';
  const start = !time ? undefined : allDay ? time.start_date + 'T12:00Z' : time.start;
  const zone = allDay ? 'UTC' : time?.timezone;
  const dated = start !== undefined && Number.isFinite(Date.parse(start));
  const guests = list(r.attendees);
  return <article class="action-record" data-record="event" aria-label="Event">
    <div class="record-head">
      {dated && <span class="date-tile" aria-hidden="true">
        <small>{format(start, {weekday: 'short'}, zone)}</small><b>{format(start, {day: 'numeric'}, zone)}</b>
      </span>}
      <div class="record-title">
        <h3>{text(r.title) || 'Untitled event'}</h3>
        {time && <p class="muted">{describeTime(time)}</p>}
      </div>
    </div>
    <Row icon="pin" label="Where" value={text(r.location)} />
    {/* The approved guests are the whole list; no organizer is added. */}
    <Row icon="people" label="Guests" value={guests.length ? guests.join('\n') : 'No guests'} />
    {text(r.description) && <div class="event-description"><span class="eyebrow">Notes</span><p>{r.description as string}</p></div>}
  </article>;
}

function EmailRecord({r}: {r: SharedRecord}) {
  const to = list(r.to), cc = list(r.cc);
  const body = text(r.body_text);
  const attachments = Array.isArray(r.attachments) ? r.attachments : [];
  return <article class="action-record" data-record="email" aria-label="Email">
    <h3 class="email-subject">{text(r.subject) || 'No subject'}</h3>
    {to.length || cc.length ? <dl class="addresses">
      {([['To', to], ['Cc', cc]] as const).map(([label, values]) => values.length
        ? <div key={label}><dt>{label}</dt><dd>{values.join(', ')}</dd></div> : null)}
    </dl> : null}
    {body ? <div class="email-body">{body}</div> : <p class="sharing-note">This email has no message body.</p>}
    {attachments.length ? <div class="attachments">
      <span class="eyebrow">Attachments</span>
      {attachments.map((attachment, index) => {
        const ext = /\.([a-z0-9]{1,4})$/i.exec(attachment.filename || '')?.[1]?.toUpperCase();
        return <div class="attachment" key={index}>
          <span class="file-tile" aria-hidden="true">{ext || <Icon name="file" size={16} />}</span>
          <div>
            <strong>{attachment.filename || 'Unnamed attachment'}</strong>
            <span class="muted">{[attachment.media_type, sizeLabel(attachment.size_bytes)].filter(Boolean).join(' · ')}</span>
          </div>
        </div>;
      })}
    </div> : null}
  </article>;
}

// A Google Docs write: what the owner approved, under a receipt, with the
// document's own link. The record carries only the approved inputs and the
// link; the document itself is never read back. The link is offered only
// when view.can_open says it opens for the requester.
const DOC_RECEIPTS: Record<string, [string, string]> = {
  'documents.create': ['Document created', 'Created in'], 'documents.append': ['Text added', 'Added to a document in'],
  'documents.replace': ['Text replaced', 'Changed in a document in'], 'documents.comment': ['Comment added', 'Commented on a document in'],
};

function DocumentAction({data, opens, kind, owner, openLink}: {data: ResultData; opens: boolean; kind: string; owner?: string; openLink?: (url: string) => void}) {
  const [heading, where] = DOC_RECEIPTS[kind] || ['Document changed', 'Changed in'];
  const service = connectorName() ?? 'Google Docs';
  const whose = owner ? owner + '’s ' + service : 'the owner’s ' + service;
  const written = data.written && typeof data.written === 'object' && !Array.isArray(data.written) ? data.written : undefined;
  const url = text(written?.url) || text(data.url);
  if (!written) return <div class="receipt">
    <span class="receipt-icon"><Icon name="notes" size={18} /></span>
    <div><h2>{heading}</h2>
      <p>{`${where} ${whose} with their approval.`} You can continue in chat.</p>
      <OpenInDocs url={url} opens={opens} owner={owner} openLink={openLink} /></div>
  </div>;
  const account = text(written.account);
  const r = written;
  let body;
  if (kind === 'documents.create') body = <>
    <h3 class="email-subject">{text(r.title) || 'Untitled document'}</h3>
    {text(r.content) ? <DocText text={r.content as string} class="doc-preview" /> : <p class="sharing-note">The document was created empty.</p>}
  </>;
  else if (kind === 'documents.replace') body = <>
    <h3>Every match replaced</h3>
    <div class="doc-change">
      <div class="was"><span class="eyebrow">Found</span><p>{typeof r.find === 'string' ? r.find : ''}</p></div>
      <div class="now"><span class="eyebrow">Replaced with</span><p>{typeof r.replace_with === 'string' && r.replace_with ? r.replace_with : '(removed)'}</p></div>
    </div>
  </>;
  else body = <>
    {kind === 'documents.comment' && text(r.quote) ? <p class="sharing-note">{`About “${text(r.quote)}”`}</p> : null}
    <h3>{kind === 'documents.comment' ? 'Comment' : 'Added at the end'}</h3>
    <div class="doc-written">{text(r.text) || ''}</div>
  </>;
  return <>
    <p class="action-receipt">
      <span class="receipt-icon"><Icon name="check" size={14} /></span>
      <span><strong>{heading}</strong>{` · ${where} ${account || whose}`} with their approval.</span>
    </p>
    <article class="action-record" data-record="document" aria-label="Document">
      {body}
      <OpenInDocs url={url} opens={opens} title={kind === 'documents.create' ? text(r.title) : undefined} owner={owner} openLink={openLink} />
    </article>
  </>;
}
