import { useRef, useState } from "preact/hooks";

import type { SelectedContext } from "../controller.ts";
import type { ResultData, SharedRecord } from "../types.ts";
import { BackButton, Empty, Heading, listKeys, narrow } from "./common.tsx";
import { date, time } from "./format.ts";
import { pageAccounts } from "../accounts.ts";

type Props = { data: ResultData; selectedContext: SelectedContext; owner?: string };

// Documents as the requester receives them: a list beside the open document.
// `notes.search` shares titles and dates only, never what a page says. A
// document's link is never drawn. It opens only for people the owner already
// shares the document with, and it names the app that holds it.
export function DocumentsView({data, selectedContext, owner}: Props) {
  const entries = (data.records || []) as SharedRecord[];
  const accounts = pageAccounts(entries);
  const from = accounts.only && <span class="record-account" title={accounts.only}>From {accounts.only}</span>;
  const [selected, setSelected] = useState(0);
  const [open, setOpen] = useState(false);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);

  const [first] = entries;
  if (!first) return <>
    <Heading icon="file" title="Documents" count={0} />
    <Empty title="No matching documents" message={`${owner || 'The owner'} approved sharing this result.`} icon="file" />
  </>;

  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const when = (value: unknown) => text(value) ? date(value as string) + ' · ' + time(value as string) : undefined;
  function select(index: number) {
    const entry = entries[index];
    if (!entry) return;
    setSelected(index); setOpen(true);
    selectedContext(entry, text(entry.title) || 'Shared document', index, true);
    if (narrow()) requestAnimationFrame(() => heading.current?.focus({preventScroll: true}));
  }

  const entry = entries[selected] ?? first;
  const dates = [text(entry.created_at) && 'Created ' + when(entry.created_at), text(entry.last_edited_at) && 'Edited ' + when(entry.last_edited_at)]
    .filter(Boolean).join(' · ');
  const reader = <section class="mail-detail doc-detail" id="document-detail" aria-label="Document">
    {entries.length > 1 && <BackButton label="All documents" onClick={() => { setOpen(false); buttons.current[selected]?.focus(); }} />}
    {accounts.labels[selected] && <span class="record-account detail-account" title={accounts.labels[selected]}>{accounts.labels[selected]}</span>}
    <h3 class="email-subject" tabIndex={-1} ref={heading}>{text(entry.title) || 'Title not shared'}</h3>
    {dates && <p class="muted doc-dates">{dates}</p>}
    <p class="sharing-note">{`${owner || 'The owner'} shared titles and dates only. What this document says was not shared.`}</p>
  </section>;

  if (entries.length === 1) return <>
    <Heading icon="file" title="Document">{from}</Heading>
    <div class="mail-reader single">{reader}</div>
  </>;
  return <>
    <Heading icon="file" title="Documents" count={entries.length}>{from}</Heading>
    <div class="mail-reader" data-detail={String(open)}>
      <nav class="mail-list" aria-label="Shared documents">
        {entries.map((e, index) => <button type="button" class="mail-item" key={index} aria-pressed={index === selected}
          aria-controls="document-detail" ref={b => { buttons.current[index] = b; }} onClick={() => select(index)}
          onKeyDown={listKeys(buttons.current, index)}>
          <span class="mail-subject">{text(e.title) || 'Title not shared'}</span>
          {text(e.last_edited_at) && <span class="mail-date">Edited {date(e.last_edited_at as string)}</span>}
          {accounts.labels[index] && <span class="record-account" title={accounts.labels[index]}>{accounts.labels[index]}</span>}
        </button>)}
      </nav>
      {reader}
    </div>
  </>;
}
