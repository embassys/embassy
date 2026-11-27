import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";

import type { RecordDetails } from "../details.ts";
import type { SelectedContext } from "../controller.ts";
import type { DetailValue, ResultData, SharedRecord, View } from "../types.ts";
import { Agent } from "../ui/brand.tsx";
import { BackButton, Empty, Heading, listKeys, narrow } from "./common.tsx";
import { DocText, OpenInDocs } from "./DocText.tsx";
import { date, time } from "./format.ts";
import { pageAccounts } from "../accounts.ts";
import { docOpens } from "../doc-text.ts";

type Props = { data: ResultData; view: View; loader?: RecordDetails; selectedContext: SelectedContext; owner?: string; openLink?: (url: string) => void };

const LOADING: Record<string, string> = {
  loading: 'Opening document…', running: 'Opening document…', check_error: 'Could not open this document.',
  expired: 'This document request expired.', result_unavailable: 'This document is no longer available with the current permission.',
};

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

// Google Docs from read_doc (documents.search): a list of the documents a
// search found beside the open one. A listing carries titles, links and dates;
// a document's text arrives when it is opened, through get_record_details like
// an email body, or at once when read_doc named the document. The text is
// drawn as simple Markdown, every value a text node. "Open in Google Docs"
// shows only where view.can_open says the link opens for the requester; a
// document opened from the listing keeps its listing entry's answer.
export function GoogleDocsView({data, view, loader, selectedContext, owner, openLink}: Props) {
  const entries = useMemo(() => (data.records || []).map(entry => ({...entry}) as SharedRecord), [data]);
  const accounts = useMemo(() => pageAccounts(data.records), [data]);
  const states = useMemo(() => new Map((view.record_details || []).map(item => [item.index, item.state])), [view]);
  const [selected, setSelected] = useState(0);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState<DetailValue | undefined>();
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const current = useRef(0);
  const detach = useRef<(() => void) | undefined>(undefined);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const who = owner || 'the owner';

  useEffect(() => () => detach.current?.(), []);
  useEffect(() => {
    if (focusHeading.current) { focusHeading.current = false; heading.current?.focus({preventScroll: true}); }
  });

  const [first] = entries;
  if (!first) return <>
    <Heading icon="file" title="Documents" count={0} />
    <Empty title="No matching documents" message={`${owner || 'The owner'} approved sharing this result.`} icon="file" />
  </>;

  const title = (entry: SharedRecord) => text(entry.title) || 'Untitled document';
  function receiver(index: number) {
    return (value: DetailValue) => {
      const entry = entries[index];
      if (current.current !== index || !entry) return;
      if (value.status === 'succeeded' && value.record) {
        Object.assign(entry, value.record);
        entry.detailExecution = value.execution_id;
        entry.detailIndex = value.execution_id === loader?.executionId ? index : 0;
        states.set(index, 'loaded');
        selectedContext(entry, title(entry), index, false);
        setLoading(undefined); refresh(0); return;
      }
      setLoading(value);
    };
  }
  function load(index: number) {
    const entry = entries[index];
    if (!entry) return;
    selectedContext(entry, title(entry), index, true);
    detach.current = loader!.open(index, receiver(index));
  }
  function select(index: number) {
    const entry = entries[index];
    if (!entry) return;
    detach.current?.(); detach.current = undefined;
    current.current = index;
    setSelected(index); setLoading(undefined);
    selectedContext(entry, title(entry), index, true);
    if (states.get(index) === 'deferred' && entry.body_text == null && loader) detach.current = loader.open(index, receiver(index));
    setOpen(true);
    if (narrow()) focusHeading.current = true;
  }

  const entry = entries[selected] ?? first;
  const state = states.get(selected);
  const edited = text(entry.modified_at);
  let body;
  if (typeof entry.body_text === 'string') body = entry.body_text.trim()
    ? <DocText text={entry.body_text} /> : <p class="sharing-note">This document is empty.</p>;
  else if (state === 'deferred' && loader) {
    const pending = loading && ['loading', 'running'].includes(loading.status);
    body = <div class="email-loading" role="status">
      {!loading ? <button type="button" class="quiet detail-retry" onClick={() => load(selected)}>Open document</button>
        : loading.status === 'pending_review' ? <div class="review-note"><Agent mood="look" />
          <div><strong>Waiting for {who} to approve this document.</strong><span>It opens here if they share it. Nothing else reaches your assistant.</span></div></div>
        : <>
          {pending && <span class="detail-spinner" />}
          <p>{loading.code === 'response_too_large' ? 'This document is too large to display.'
            : loading.status === 'rejected' ? `${owner || 'The owner'} declined to share this document.`
            : LOADING[loading.status] || 'This document could not be opened.'}</p>
          {loading.status === 'check_error' && <button type="button" class="quiet detail-retry" onClick={() => loader.retry()}>Retry</button>}
        </>}
    </div>;
  }
  else body = <p class="sharing-note">{`${owner || 'The owner'} shared this document’s title and date. Ask in chat to open it.`}</p>;

  return <>
    <Heading icon="file" title={entries.length === 1 ? 'Document' : 'Documents'} count={entries.length === 1 ? undefined : entries.length}>
      {accounts.only && <span class="record-account" title={accounts.only}>From {accounts.only}</span>}
    </Heading>
    <div class={'mail-reader' + (entries.length === 1 ? ' single' : '')} data-detail={String(open)}>
      {entries.length > 1 && <nav class="mail-list" aria-label="Shared documents">
        {entries.map((e, index) => <button type="button" class="mail-item doc-item" key={index} aria-pressed={index === selected}
          aria-controls="document-detail" ref={b => { buttons.current[index] = b; }} onClick={() => select(index)}
          onKeyDown={listKeys(buttons.current, index)}>
          <span class="mail-subject">{title(e)}</span>
          {text(e.modified_at) && <span class="mail-date">Edited {date(e.modified_at as string)}</span>}
          {accounts.labels[index] && <span class="record-account" title={accounts.labels[index]}>{accounts.labels[index]}</span>}
        </button>)}
      </nav>}
      <section class="mail-detail doc-detail" id="document-detail" aria-label="Document">
        {entries.length > 1 && <BackButton label="All documents" onClick={() => { setOpen(false); buttons.current[selected]?.focus(); }} />}
        {accounts.labels[selected] && <span class="record-account detail-account" title={accounts.labels[selected]}>{accounts.labels[selected]}</span>}
        <h3 class="email-subject" tabIndex={-1} ref={heading}>{title(entry)}</h3>
        <div class="doc-meta">
          {edited && <p class="muted doc-dates">Edited {date(edited)} · {time(edited)}</p>}
          <OpenInDocs url={entry.url} opens={docOpens(view.can_open, selected)} title={text(entry.title)} owner={owner} openLink={openLink} />
        </div>
        {body}
      </section>
    </div>
  </>;
}
