import type { RecordDetails } from "../details.ts";
import type { SelectedContext } from "../controller.ts";
import { templateName } from "../controller.ts";
import { brandName } from "../brand.ts";
import { accountChoices, hasCalendarChoices, skippedNotice } from "../accounts.ts";
import type { AccessEntry, ResultData, View } from "../types.ts";
import { Avatar } from "../ui/brand.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import { ActionResult } from "./Action.tsx";
import { CalendarView } from "./Calendar.tsx";
import { DocumentsView } from "./Documents.tsx";
import { GoogleDocsView } from "./GoogleDocs.tsx";
import { EmailView } from "./Email.tsx";
import { LocationView } from "./Location.tsx";
import { TasksView } from "./Tasks.tsx";
import { Empty, Heading } from "./common.tsx";
import { date, shortDate } from "./format.ts";
import { fieldLabel, linkingConnector, presentation } from "../presentation.ts";

type Props = { data: ResultData; view: View; openLink?: (url: string) => void; details?: RecordDetails; selectedContext: SelectedContext; owner?: string };

const DOCUMENT_ACTIONS = ['documents.create', 'documents.append', 'documents.replace', 'documents.comment'];

export function resultKind(data: ResultData, view: View) {
  return view.kind || presentation()?.capability.id || (data.busy ? 'calendar.availability' : typeof data.latitude === 'number' && typeof data.longitude === 'number' ? 'location.read' : data.status === 'sent' ? 'email.send'
    : typeof data.document_id === 'string' ? (data.status === 'created' ? 'documents.create' : data.status === 'commented' ? 'documents.comment' : data.written?.find !== undefined ? 'documents.replace' : 'documents.append')
    : data.status === 'created' ? 'calendar.create_event'
    : data.records?.some(e => e.time || e.title) ? 'calendar.events' : data.records ? 'email.search' : 'unknown');
}

// Render only the approved projection. Email HTML passes through an allowlist;
// all other provider values remain text nodes.
export function Results({data, view, openLink, details, selectedContext, owner}: Props) {
  const kind = resultKind(data, view);
  const documents = documentsView(kind, view);
  let body;
  if (kind === 'access') body = <AccessView data={data} />;
  else if (kind === 'account_required') body = <AccountChoices data={data} />;
  else if (kind === 'email.search') body = <EmailView data={data} view={view} loader={details} selectedContext={selectedContext} owner={owner} openLink={openLink} />;
  else if (kind === 'calendar.events' || kind === 'calendar.availability')
    body = <CalendarView data={data} view={{...view, kind}} openLink={openLink} selectedContext={selectedContext} owner={owner} />;
  else if (documents === 'listed')
    body = <DocumentsView data={data} selectedContext={selectedContext} owner={owner} />;
  else if (documents === 'linked')
    body = <GoogleDocsView data={data} view={view} loader={details} selectedContext={selectedContext} owner={owner} openLink={openLink} />;
  else if (kind === 'profile.read') body = <ProfileView data={data} owner={owner} />;
  else if (kind === 'location.read') body = <LocationView data={data} owner={owner} openLink={openLink} />;
  else if (kind === 'email.send' || kind === 'calendar.create_event' || DOCUMENT_ACTIONS.includes(kind))
    body = <ActionResult data={data} view={view} kind={kind} owner={owner} openLink={openLink} />;
  else if (kind === 'tasks.list') body = <TasksView data={data} owner={owner} />;
  else if (presentation()?.kind && data.records?.length) body = <FieldsView data={data} />;
  else body = <Empty title="Result ready" message="Your assistant can help you with the approved result." icon="file" />;
  // Some granted accounts could not be read while others were.
  const skipped = kind === 'access' || kind === 'account_required' ? undefined : skippedNotice(data, owner);
  return <>
    {skipped && <div class="account-notice" role="note"><Icon name="info" size={15} /><p>{skipped}</p></div>}
    {body}
    {data.next_cursor ? <div class="more"><Icon name="info" size={15} /><p>More results are available. Ask in chat for the next page.</p></div> : null}
  </>;
}

// A document search: with "Open in …" and opening a document's text when its
// connector says where its documents open (Google Docs), titles only when it
// does not (Notion). By the capability's renderer, else by the operation.
function documentsView(kind: string, view: View): 'linked' | 'listed' | undefined {
  const drawn = presentation()?.capability;
  if (drawn?.renderer === 'documents' && drawn.effect === 'read' && (view.renderer ?? 'documents') === 'documents')
    return linkingConnector() || view.record_details ? 'linked' : 'listed';
  return kind === 'documents.search' ? 'linked' : kind === 'notes.search' ? 'listed' : undefined;
}

// A kind this card has no layout of its own for: each record's fields as
// labelled rows in a small group under its title, labelled by the catalog (kind and connector), so a new kind
// draws without a card release.
function FieldsView({data}: {data: ResultData}) {
  const records = data.records ?? [];
  const shown = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
  // Each record is a small group: its title on top, then its other fields.
  const titleField = (record: Record<string, unknown>) => ['title', 'name', 'subject'].find(f => typeof record[f] === 'string' && (record[f] as string).trim());
  return <section class="fields-view">
    <Heading icon="file" title={presentation()?.kind?.display_name ?? 'Result'} count={records.length} />
    {records.map((record, i) => {
      const head = titleField(record);
      return <div class="field-group" key={i}>
        {head && <p class="field-title">{record[head] as string}</p>}
        <dl class="field-rows">
          {Object.entries(record).filter(([field, value]) => field !== 'id' && field !== head && shown(value) !== undefined).map(([field, value]) =>
            <div class="field-row" key={field}><dt>{fieldLabel(field) ?? field.replace(/_/g, ' ')}</dt><dd>{shown(value)}</dd></div>)}
        </dl>
      </div>;
    })}
  </section>;
}

// The owner's own Embassys contact details. Each field is null when the owner
// did not share it or has not filled it in.
function ProfileView({data, owner}: {data: ResultData; owner?: string}) {
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
  const handle = text(data.handle);
  const rows: [IconName, string, string | undefined][] = [
    ['people', 'Name', text(data.display_name)], ['people', 'Username', handle && '@' + handle],
    ['mail', 'Email', text(data.email)], ['phone', 'Phone', text(data.phone_number)],
  ];
  if (!rows.some(([, , value]) => value))
    return <Empty title="No contact details shared" message={`${owner || 'The owner'} has no approved details to show.`} icon="people" />;
  // One group, like a contact card: the name on top, then each detail shared.
  const name = text(data.display_name);
  return <section class="profile-details" aria-label="Contact details">
    <Heading icon="people" title="Contact details" />
    <div class="field-group">
      {name && <p class="field-title">{name}</p>}
      <dl class="field-rows">
        {rows.slice(name ? 1 : 0).filter(([, , value]) => value).map(([, label, value]) =>
          <div class="field-row" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
    </div>
  </section>;
}

// The accounts a write could use. The assistant asks which one and calls
// again; nothing here acts, so the labels are plain text, not buttons.
function AccountChoices({data}: {data: ResultData}) {
  const labels = accountChoices(data);
  if (!labels.length) return null;
  const calendars = hasCalendarChoices(data);
  const heading = calendars ? "Calendars available" : "Accounts this permission covers";
  return <section class="access-group account-choices" aria-label={heading}>
    <h2 class="access-heading">{heading}</h2>
    <ul class="access-list">
      {labels.map((label, i) => <li class="access-row account-choice" key={i}>
        <span class="account-icon"><Icon name={calendars ? "calendar" : "mail"} size={16} /></span>
        <p class="access-name" title={label}>{label}</p>
      </li>)}
    </ul>
  </section>;
}

// One plain line for what a permission covers, from its approved limits:
// "Email from apple.com", "Email about “Invoice”", "Busy times".
const listed = (values: string[]) => values.length > 2 ? `${values[0]} and ${values.length - 1} more` : values.join(' and ');
const quoted = (values: string[]) => values.length > 2 ? `“${values[0]}” or ${values.length - 1} more` : values.map(v => `“${v}”`).join(' or ');
// Statuses in the web app's words. A status this card does not know reads
// Unavailable rather than its raw code.
const STATUS: Record<string, string> = {suspended: 'Paused', paused: 'Paused', revoked: 'Ended', expired: 'Expired', pending: 'Waiting for approval',
  exhausted: 'No opens left', not_yet_valid: 'Not started yet', unavailable: 'Unavailable', connection_unavailable: 'Account disconnected'};
const statusLabel = (status: string) => Object.hasOwn(STATUS, status) ? STATUS[status] : 'Unavailable';
function accessLine(entry: AccessEntry) {
  const params = (entry.params && typeof entry.params === 'object' ? entry.params : {}) as Record<string, unknown>;
  const list = (key: string) => {
    const value = params[key];
    return (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  };
  const senders = list('senders'), recipients = list('recipients'), subjects = list('subjects'), to = list('to'), query = list('query'), title = list('title');
  const about = subjects.length ? ` about ${quoted(subjects)}` : '';
  if (senders.length) return `Email from ${listed(senders)}${about}`;
  if (recipients.length) return `Email to ${listed(recipients)}${about}`;
  if (subjects.length) return `Email${about}`;
  if (to.length) return `Send one email to ${listed(to)}`;
  if (query.length) return `Documents matching ${quoted(query)}`;
  if (title.length) return `Add “${title[0]}” to the calendar`;
  const name = templateName(entry.template) || entry.template_name;
  const window = params.window as {start?: string; end?: string} | undefined;
  if (window?.start && window.end) return `${name ? name + ', ' : ''}${shortDate(window.start)} to ${shortDate(Date.parse(window.end) - 1)}`;
  return name || '';
}

// Rows like the web app's lists: a name, one plain line, one status.
function AccessView({data}: {data: ResultData}) {
  const grants = data.grants || (data.grant_id ? [data as AccessEntry] : []);
  const links = data.saved_links || [];
  const presented = data.presented_link ? [data.presented_link] : [];
  const groups: [string, AccessEntry[]][] = [["Permissions", grants], ["Saved links", links], ["Shared link", presented]];
  if (!grants.length && !links.length && !presented.length)
    return <Empty title="No access found" message={`Ask your assistant to request permission, or add a shared link in ${brandName()}.`} icon="people" />;
  return <>{groups.filter(([, entries]) => entries.length).map(([title, entries]) => <section class="access-group" key={title}>
    <h2 class="access-heading">{title}{entries.length > 1 && <span class="access-count">· {entries.length}</span>}</h2>
    <ul class="access-list">
      {entries.map((entry, i) => {
        const person = data.role === 'owner' ? entry.requester : entry.owner;
        const name = entry.nickname || person?.display_name || (person?.handle ? '@' + person.handle : '') || templateName(entry.template) || entry.template_name || 'Permission';
        const handle = person?.handle && name !== '@' + person.handle ? '@' + person.handle : '';
        const until = entry.valid_until || entry.expires_at;
        // A permission's valid_until is null when it has no end date. Links always end.
        const endless = !until && entry.valid_until === null;
        const paused = !!entry.status && !['active', 'approved'].includes(entry.status);
        const unusable = !paused && entry.usable_by_this_agent === false;
        const status = [
          until ? (entry.expires_at && !entry.valid_until ? 'Expires ' : 'Until ') + date(until) : endless ? 'No end date' : '',
          entry.remaining_uses === undefined ? '' : entry.remaining_uses == null ? 'Unlimited opens' : `${entry.remaining_uses} ${entry.remaining_uses === 1 ? 'open' : 'opens'} left`,
        ].filter(Boolean).join(' · ');
        const line = accessLine(entry);
        // Present only when the permission covers several of the owner's accounts.
        const accounts = accountChoices(entry);
        return <li class="access-row" key={i}>
          <Avatar person={person} name={name} size={32} />
          <div class="access-copy">
            <p class="access-name"><strong>{name}</strong>{handle && <span class="access-handle"> · {handle}</span>}</p>
            {line && <p class="access-line">{line}</p>}
            {accounts.length > 1 && <p class="access-accounts" title={accounts.join(', ')}>{accounts.length} accounts · {accounts.join(', ')}</p>}
            {paused ? <p class="access-status attention">{statusLabel(entry.status!)}{until ? ` · until ${date(until)}` : ''}</p>
              : unusable ? <p class="access-status attention">This assistant can’t use it{until ? ` · until ${date(until)}` : ''}</p>
              : status && <p class="access-status">{status}</p>}
          </div>
        </li>;
      })}
    </ul>
  </section>)}</>;
}
