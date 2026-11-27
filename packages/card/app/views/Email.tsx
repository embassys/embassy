import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";

import type { RecordDetails } from "../details.ts";
import type { SelectedContext } from "../controller.ts";
import type { DetailValue, ResultData, SharedRecord, View } from "../types.ts";
import { Agent, Avatar } from "../ui/brand.tsx";
import { Icon } from "../ui/icons.tsx";
import { BackButton, Empty, Heading, listKeys, narrow } from "./common.tsx";
import { date, shortDate, sizeLabel, time } from "./format.ts";
import { EmailBody, LinkedText } from "./EmailBody.tsx";
import { linkParts } from "@embassys/design/links";
import { pageAccounts } from "../accounts.ts";

/**
 * A preview line in the list: a link as its words or short address, never
 * its Markdown or the whole address (D241). Not a link itself: the line is
 * inside the button that opens the email.
 */
function linkWords(text: string): string {
  return linkParts(text).map(part => typeof part === 'string' ? part : part.text).join('');
}

type Props = { data: ResultData; view: View; loader?: RecordDetails; selectedContext: SelectedContext; owner?: string; openLink?: (url: string) => void };
type FileState = { label: string; disabled: boolean; waiting: boolean; url?: string; retry?: boolean; note?: string };

/** "Pat Pending <pat@example.com>" as its name and address; a bare address is its own name. */
export function splitAddress(value?: string): { name: string; address?: string } {
  const text = (value || '').trim();
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(text);
  if (m && m[1]) return { name: m[1].trim(), address: m[2]!.trim() };
  if (m) return { name: m[2]!.trim() };
  return { name: text };
}

/** "to Olive, Sam" from the recipients: their names, or the part of the address before the @. */
function toLine(entry: SharedRecord) {
  const all = [...(entry.to ?? []), ...(entry.cc ?? [])];
  const names = all.map(a => { const {name, address} = splitAddress(a); return address || !name.includes('@') ? name : name.split('@')[0]!; });
  if (!names.length) return '';
  return 'to ' + (names.length > 3 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(', '));
}

const LOADING: Record<string, string> = {
  loading: 'Loading email…', running: 'Loading email…', check_error: 'Could not load this email.',
  expired: 'This email request expired.', result_unavailable: 'This email is no longer available with the current permission.',
};

export function EmailView({data, view, loader, selectedContext, owner, openLink}: Props) {
  const entries = useMemo(() => (data.records || []).map(entry => ({...entry}) as SharedRecord), [data]);
  const accounts = useMemo(() => pageAccounts(data.records), [data]);
  const states = useMemo(() => new Map((view.record_details || []).map(item => [item.index, item.state])), [view]);
  const [selected, setSelected] = useState(0);
  const [addresses, setAddresses] = useState(false);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState<DetailValue | undefined>();
  const [files, setFiles] = useState<Record<number, FileState>>({});
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const current = useRef(0);
  const detach = useRef<(() => void) | undefined>(undefined);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const subject = useRef<HTMLHeadingElement>(null);
  const focusSubject = useRef(false);
  const who = owner || 'the owner';

  useEffect(() => () => detach.current?.(), []);
  useEffect(() => {
    if (focusSubject.current) { focusSubject.current = false; subject.current?.focus({preventScroll: true}); }
  });

  const [first] = entries;
  if (!first) return <>
    <Heading icon="mail" title="Emails" count={0} />
    <Empty title="No matching emails" message={`${owner || 'The owner'} approved sharing this result.`} />
  </>;

  function receiver(index: number) {
    return (value: DetailValue) => {
      const entry = entries[index];
      if (current.current !== index || !entry) return;
      if (value.status === 'succeeded' && value.record) {
        Object.assign(entry, value.record);
        entry.detailExecution = value.execution_id;
        entry.detailIndex = value.execution_id === loader?.executionId ? index : 0;
        states.set(index, 'loaded');
        selectedContext(entry, entry.subject || 'Shared email', index, false);
        setLoading(undefined); refresh(0); return;
      }
      setLoading(value);
    };
  }
  function load(index: number) {
    const entry = entries[index];
    if (!entry) return;
    selectedContext(entry, entry.subject || 'Shared email', index, true);
    detach.current = loader!.open(index, receiver(index));
  }
  function select(index: number) {
    const entry = entries[index];
    if (!entry) return;
    detach.current?.(); detach.current = undefined;
    current.current = index;
    setSelected(index); setLoading(undefined); setFiles({}); setAddresses(false);
    selectedContext(entry, entry.subject || 'Shared email', index, true);
    if (states.get(index) === 'deferred' && loader) detach.current = loader.open(index, receiver(index));
    setOpen(true);
    if (narrow()) focusSubject.current = true;
  }
  function download(attachmentIndex: number) {
    const entry = entries[selected], index = selected;
    if (!entry) return;
    const update = (patch: FileState) => setFiles(all => ({...all, [attachmentIndex]: patch}));
    update({label: 'Preparing…', disabled: true, waiting: true});
    detach.current?.();
    detach.current = loader!.openAttachment(entry.detailExecution || loader!.executionId, entry.detailIndex ?? index, attachmentIndex, value => {
      if (current.current !== index) return;
      const pending = ['loading', 'running', 'pending_review'].includes(value.status);
      const labels: Record<string, string> = {loading: 'Preparing…', running: 'Preparing…', pending_review: 'Waiting for approval…',
        rejected: 'Download declined', expired: 'Download expired', check_error: 'Retry download'};
      if (value.status === 'succeeded' && value.download_url) update({label: 'Download file', disabled: false, waiting: false, url: value.download_url});
      else update({label: labels[value.status] || 'Download unavailable', waiting: pending,
        disabled: pending || value.status !== 'check_error', retry: value.status === 'check_error'});
    });
  }

  const entry = entries[selected] ?? first;
  const state = states.get(selected);
  let body;
  if (entry.body_html) body = <EmailBody html={entry.body_html} text={entry.body_text} openLink={openLink} />;
  else if (entry.body_text) body = <div class="email-body"><LinkedText text={entry.body_text} openLink={openLink} /></div>;
  else if (Object.hasOwn(entry, 'body_text') || Object.hasOwn(entry, 'body_html')) body = <p class="sharing-note">This email has no message body.</p>;
  else if (state === 'deferred' && loader) {
    const pending = loading && ['loading', 'running'].includes(loading.status);
    body = <div class="email-loading" role="status">
      {!loading ? <button type="button" class="quiet detail-retry" onClick={() => load(selected)}>Load message</button>
        : loading.status === 'pending_review' ? <div class="review-note"><Agent mood="look" />
          <div><strong>Waiting for {who} to approve this email.</strong><span>It opens here if they share it. Nothing else reaches your assistant.</span></div></div>
        : <>
          {pending && <span class="detail-spinner" />}
          <p>{loading.code === 'response_too_large' ? 'This message is too large to display.'
            : loading.status === 'rejected' ? `${owner || 'The owner'} declined to share this email.`
            : LOADING[loading.status] || 'This email could not be loaded.'}</p>
          {loading.status === 'check_error' && <button type="button" class="quiet detail-retry" onClick={() => loader.retry()}>Retry</button>}
        </>}
    </div>;
  }
  else if (state === 'unavailable') body = <p class="sharing-note">This message is too large to display. Its shared metadata is shown here.</p>;
  else body = <>
    {entry.snippet && <div class="email-body"><LinkedText text={entry.snippet} openLink={openLink} /></div>}
    <p class="sharing-note">{entry.snippet ? 'Preview only. The full message was not shared.' : 'The message content was not shared.'}</p>
  </>;

  return <>
    <Heading icon="mail" title="Emails" count={entries.length}>{accounts.only && <span class="record-account" title={accounts.only}>From {accounts.only}</span>}</Heading>
    <div class={'mail-reader' + (entries.length === 1 ? ' single' : '')} data-detail={String(open)}>
      <nav class="mail-list" aria-label="Shared emails">
        {entries.map((e, index) => <button type="button" class="mail-item" key={index} aria-pressed={index === selected}
          aria-controls="email-detail" ref={b => { buttons.current[index] = b; }} onClick={() => select(index)}
          onKeyDown={listKeys(buttons.current, index)}>
          <Avatar name={splitAddress(e.from).name || '?'} size={30} />
          <span class="mail-item-text">
            <span class="mail-item-top">
              <span class="sender">{splitAddress(e.from).name || 'Sender not shared'}</span>
              {e.received_at && <span class="mail-date">{shortDate(e.received_at)}</span>}
            </span>
            <span class="mail-subject">{e.subject || 'Subject not shared'}{e.attachments?.length ? <span class="mail-clip" aria-label={e.attachments.length === 1 ? '1 attachment' : `${e.attachments.length} attachments`}><Icon name="clip" size={12} /></span> : null}</span>
            {(e.snippet || e.body_text) && <span class="mail-snippet">{linkWords(e.snippet || e.body_text!)}</span>}
            {accounts.labels[index] && <span class="record-account" title={accounts.labels[index]}>{accounts.labels[index]}</span>}
          </span>
        </button>)}
      </nav>
      <section class="mail-detail" id="email-detail" aria-label="Email details">
        {entries.length > 1 && <BackButton label="All emails" onClick={() => { setOpen(false); buttons.current[selected]?.focus(); }} />}
        {accounts.labels[selected] && <span class="record-account detail-account" title={accounts.labels[selected]}>{accounts.labels[selected]}</span>}
        <h3 class="email-subject" tabIndex={-1} ref={subject}>{entry.subject || 'Subject not shared'}</h3>
        <div class="sender-line">
          <Avatar name={splitAddress(entry.from).name || '?'} size={36} />
          <div class="sender-copy">
            <strong title={splitAddress(entry.from).address}>{splitAddress(entry.from).name || 'Sender not shared'}</strong>
            {(entry.to?.length || entry.cc?.length) ? <button type="button" class="to-line" aria-expanded={addresses} aria-controls="email-addresses"
              onClick={() => setAddresses(!addresses)}>{toLine(entry)}<Icon name="down" size={12} /></button> : null}
          </div>
          {entry.received_at && <span class="sender-date muted">{date(entry.received_at) + ', ' + time(entry.received_at)}</span>}
        </div>
        {(entry.to?.length || entry.cc?.length) && addresses ? <dl class="addresses" id="email-addresses">
          {splitAddress(entry.from).address && <div><dt>From</dt><dd>{entry.from}</dd></div>}
          {(['to', 'cc'] as const).map(key => { const list = entry[key]; return list?.length ? <div key={key}><dt>{key === 'to' ? 'To' : 'Cc'}</dt><dd>{list.join(', ')}</dd></div> : null; })}
        </dl> : null}
        {body}
        {entry.attachments?.length ? <div class="attachments">
          <span class="eyebrow">Attachments</span>
          {entry.attachments.map((attachment, attachmentIndex) => {
            const file = files[attachmentIndex];
            const ext = /\.([a-z0-9]{1,4})$/i.exec(attachment.filename || '')?.[1]?.toUpperCase();
            return <div class="attachment" key={attachmentIndex}>
              <span class="file-tile" aria-hidden="true">{ext || <Icon name="file" size={16} />}</span>
              <div>
                <strong>{attachment.filename || 'Unnamed attachment'}</strong>
                <span class="muted">{[attachment.media_type, sizeLabel(attachment.size_bytes)].filter(Boolean).join(' · ')}</span>
                {file?.note && <span class="muted">{file.note}</span>}
                {!(view.download_url || view.attachment_downloads) || !loader ? <span class="muted">Downloads need {who}’s permission.</span> : null}
              </div>
              {view.download_url && loader ? <button type="button" class="quiet attachment-download"
                onClick={() => loader.openLink(view.download_url!).catch(() => setFiles(all => ({...all, [attachmentIndex]: {label: '', disabled: false, waiting: false,
                  note: 'The host could not open the download. Ask your assistant for the link.'}})))}><Icon name="download" size={14} />Download file</button>
              : view.attachment_downloads && loader ? <button type="button" class="quiet attachment-download" disabled={file?.disabled}
                data-waiting={file ? String(file.waiting) : undefined}
                onClick={() => file?.url ? loader.openLink(file.url).catch(() => setFiles(all => ({...all, [attachmentIndex]: {label: 'Ask assistant for link', disabled: true, waiting: false}})))
                  : file?.retry ? loader.retry() : download(attachmentIndex)}>
                {!file && <Icon name="download" size={14} />}{file ? file.label : 'Download'}</button>
              : null}
            </div>;
          })}
        </div> : null}
      </section>
    </div>
  </>;
}
