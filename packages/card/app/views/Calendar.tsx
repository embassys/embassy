import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import type { SelectedContext } from "../controller.ts";
import type { ResultData, SharedRecord, View } from "../types.ts";
import { Icon } from "../ui/icons.tsx";
import { BackButton, Empty, Heading, Row, listKeys, narrow } from "./common.tsx";
import { pageAccounts } from "../accounts.ts";
import { pageCalendars, type CalendarTag } from "../calendars.ts";
import { LinkedText } from "./EmailBody.tsx";
import { DAY, dayKey, describeTime, eventRange, format, longDate, midnight, safeZone, shiftDay, time } from "./format.ts";

type Props = { data: ResultData; view: View; openLink?: (url: string) => void; selectedContext: SelectedContext; owner?: string };
type Entry = SharedRecord & { available?: boolean };
type Slot = { entry: Entry; start: number; end: number; allDay?: boolean; available?: boolean; key: string;
  lane?: number; columns?: number; visualEnd?: number };

export function CalendarView({data, view, openLink, selectedContext, owner}: Props) {
  const availability = view.kind === 'calendar.availability';
  const who = owner || 'the owner';
  const model = useMemo(() => {
    const entries: Entry[] = availability ? [] : (data.records || []);
    const firstZone = entries.find(e => e.time?.timezone)?.time?.timezone;
    const zone = safeZone(firstZone || Intl.DateTimeFormat().resolvedOptions().timeZone);
    const windowStart = Date.parse(view.window?.start ?? ''), windowEnd = Date.parse(view.window?.end ?? '');
    const bounded = Number.isFinite(windowStart) && windowEnd > windowStart;
    const ranges = entries.map(entry => eventRange(entry, zone));
    const valid = ranges.filter(r => r !== null);
    const start = bounded ? windowStart : valid.length ? Math.min(...valid.map(r => r.start)) : null;
    const end = bounded ? windowEnd : valid.length ? Math.max(...valid.map(r => r.end)) : null;
    const missing = entries.filter((_, i) => !ranges[i]);
    let firstDay = '', total = 0, initialDay = '';
    if (start !== null && end !== null) {
      firstDay = dayKey(start, zone);
      total = Math.round((Date.parse(dayKey(end - 1, zone)) - Date.parse(firstDay)) / DAY) + 1;
      const firstVisible = valid.filter(r => r.start < end && r.end > start).sort((a, b) => a.start - b.start)[0];
      initialDay = firstVisible ? dayKey(Math.max(start, firstVisible.start), zone) : firstDay;
    }
    return {entries, zone, windowStart, windowEnd, bounded, ranges, start, end, missing, firstDay, total, initialDay};
  }, [data, view, availability]);
  const {entries, zone, ranges, start, end, missing, firstDay, total} = model;
  const [day, setDay] = useState(model.initialDay);
  const [week, setWeek] = useState(() => model.initialDay ? Math.floor((Date.parse(model.initialDay) - Date.parse(firstDay)) / DAY / 7) * 7 : 0);
  const [selected, setSelected] = useState<{key: string; entry: Entry} | undefined>();
  const [open, setOpen] = useState(false);
  const dayButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const slotButtons = useRef(new Map<string, HTMLButtonElement | null>());
  const heading = useRef<HTMLHeadingElement>(null);
  const focus = useRef<'day' | 'title' | undefined>(undefined);

  useEffect(() => {
    if (focus.current === 'day') dayButtons.current.find(b => b?.getAttribute('aria-pressed') === 'true')?.focus();
    if (focus.current === 'title') heading.current?.focus({preventScroll: true});
    focus.current = undefined;
  });

  const accounts = useMemo(() => pageAccounts(availability ? [] : data.records), [data, availability]);
  // Several calendars on one page each keep a colour: a bar on each event and a legend naming them.
  const calendars = useMemo(() => pageCalendars(availability ? [] : data.records), [data, availability]);
  const tagOf = (entry: Entry): CalendarTag | undefined => {
    const index = entries.indexOf(entry);
    return calendars.several && index >= 0 ? calendars.tags[index] : undefined;
  };
  const tinted = (entry: Entry) => {
    const tag = tagOf(entry);
    return tag ? {class: ' tagged', style: {'--calendar-color': tag.color}, label: ', ' + tag.label} : {class: '', style: {}, label: ''};
  };
  // A read that shares busy times only (calendar.read without titles) returns
  // events with just their time and status: drawn as busy blocks, untitled.
  const busyOnly = !availability && entries.length > 0 && entries.every(e => e.title == null);
  const untitled = busyOnly ? 'Busy' : 'Title not shared';
  const title = availability
    ? <Heading icon="calendar" title={`When ${owner || 'the owner'} is free`} />
    : busyOnly ? <Heading icon="calendar" title={`When ${owner || 'the owner'} is busy`} count={entries.length}>{accounts.only && <span class="record-account" title={accounts.only}>From {accounts.only}</span>}</Heading>
    : <Heading icon="calendar" title="Calendar" count={entries.length}>{accounts.only && <span class="record-account" title={accounts.only}>From {accounts.only}</span>}</Heading>;
  if (start === null || end === null) {
    if (availability) return <>{title}<Empty title="Requested window unavailable" message="Return to chat for the shared busy times. No free time can be inferred." icon="calendar" /></>;
    if (!entries.length) return <>{title}<Empty title="No matching events" message={`${owner || 'The owner'} approved sharing this result.`} icon="calendar" /></>;
  }

  function show(entry: Entry, key: string) {
    selectedContext(entry, entry.title || 'Shared calendar time', entries.indexOf(entry), true);
    setSelected({key, entry}); setOpen(true);
    if (narrow()) focus.current = 'title';
  }
  function chooseDay(key: string, nextWeek = week) {
    setDay(key); setWeek(nextWeek); setSelected(undefined); setOpen(false); focus.current = 'day';
  }
  const back = () => { setOpen(false); if (selected) slotButtons.current.get(selected.key)?.focus(); };
  const pressed = (key: string) => selected?.key === key;

  const untimed = missing.length ? <div class="untimed">
    <span class="eyebrow">Time not shared</span>
    {missing.map((entry, i) => <button type="button" class={'untimed-event' + tinted(entry).class} style={tinted(entry).style} key={i} aria-pressed={pressed('u' + i)}
      ref={b => { slotButtons.current.set('u' + i, b); }} onClick={() => show(entry, 'u' + i)}>
      <Icon name="calendar" />{entry.title || untitled}</button>)}
  </div> : null;

  let panel;
  if (start === null || end === null) panel = untimed;
  else {
    const dayStart = midnight(day, zone), dayEnd = midnight(shiftDay(day, 1), zone);
    let slots: Slot[] = [];
    if (availability && model.bounded) {
      const lo = Math.max(model.windowStart, dayStart), hi = Math.min(model.windowEnd, dayEnd);
      const busy = (data.busy || []).map(r => ({start: Math.max(lo, Date.parse(r.start)), end: Math.min(hi, Date.parse(r.end))}))
        .filter(r => r.end > r.start).sort((a, b) => a.start - b.start);
      const merged: {start: number; end: number}[] = [];
      for (const block of busy) { const last = merged.at(-1); if (last && block.start <= last.end) last.end = Math.max(last.end, block.end); else merged.push({...block}); }
      const blocks: {start: number; end: number; available: boolean}[] = [];
      let cursor = lo;
      for (const block of merged) { if (cursor < block.start) blocks.push({start: cursor, end: block.start, available: true}); blocks.push({...block, available: false}); cursor = block.end; }
      if (cursor < hi) blocks.push({start: cursor, end: hi, available: true});
      slots = blocks.map((r, i) => ({...r, key: `a${i}`, entry: {title: r.available ? 'Available' : 'Busy', available: r.available,
        time: {kind: 'timed', start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString(), timezone: zone}}}));
    } else {
      entries.forEach((entry, i) => {
        const r = ranges[i];
        if (r && r.start < dayEnd && r.end > dayStart) slots.push({entry, key: `e${i}`, start: Math.max(r.start, dayStart), end: Math.min(r.end, dayEnd), allDay: entry.time?.kind === 'all_day'});
      });
    }
    const allDay = slots.filter(s => s.allDay), timed = slots.filter(s => !s.allDay);
    let timeline = null;
    if (timed.length) {
      const hour = 3600000;
      // The scale is elapsed time, so repeated hours at DST fall-back remain
      // distinct and spring-forward never fabricates a missing hour.
      const min = Math.min(...timed.map(s => s.start)), max = Math.max(...timed.map(s => s.end));
      const gridStart = Math.max(dayStart, dayStart + Math.floor((min - dayStart) / hour) * hour);
      const gridEnd = Math.min(dayEnd, dayStart + Math.ceil((max - dayStart) / hour) * hour);
      const height = Math.max(160, (gridEnd - gridStart) / hour * 52), scale = height / (gridEnd - gridStart);
      const lines: number[] = [];
      for (let t = gridStart; t <= gridEnd; t += hour) lines.push(t);
      timed.sort((a, b) => a.start - b.start || b.end - a.end);
      // Assign lanes per overlap group, including the minimum visible height.
      let group: Slot[] = [], groupEnd = -Infinity;
      const layOut = () => {
        const lanes: number[] = [];
        for (const s of group) { let lane = lanes.findIndex(e => e <= s.start); if (lane < 0) lane = lanes.length; lanes[lane] = s.visualEnd!; s.lane = lane; }
        for (const s of group) s.columns = lanes.length;
      };
      for (const s of timed) {
        s.visualEnd = Math.max(s.end, s.start + 40 / scale);
        if (s.start >= groupEnd) { layOut(); group = []; groupEnd = -Infinity; }
        group.push(s); groupEnd = Math.max(groupEnd, s.visualEnd);
      }
      layOut();
      timeline = <div class="timeline-scroll" tabIndex={0} role="region" aria-label="Day timeline">
        <div class="timeline" style={{height: height + 'px'}}>
          {lines.map(t => <div class="hour-line" key={t} style={{top: (t - gridStart) * scale + 'px'}}><span>{time(t, zone)}</span></div>)}
          {timed.map(s => {
            const label = s.entry.title || untitled;
            const tall = (s.end - s.start) * scale >= 44;
            const tint = availability ? tinted({}) : tinted(s.entry);
            return <button type="button" key={s.key} ref={b => { slotButtons.current.set(s.key, b); }}
              class={'calendar-event' + (availability ? (s.available ? ' free' : ' busy') : !s.entry.title ? ' busy' : '') + (s.entry.status === 'cancelled' ? ' cancelled' : '') + (tall ? '' : ' short') + tint.class}
              style={{...tint.style, top: (s.start - gridStart) * scale + 'px', height: Math.max(38, (s.end - s.start) * scale - 3) + 'px',
                left: `calc(52px + (100% - 58px) * ${s.lane! / s.columns!})`, width: `calc((100% - 58px) / ${s.columns} - 4px)`}}
              aria-label={label + ', ' + time(s.start, zone) + ' to ' + time(s.end, zone) + tint.label} aria-pressed={pressed(s.key)}
              onClick={() => show(s.entry, s.key)}>
              <strong>{label}</strong><span>{time(s.start, zone) + ' – ' + time(s.end, zone)}</span>
            </button>;
          })}
        </div>
      </div>;
    }
    const days: string[] = [];
    for (let i = week; i < Math.min(week + 7, total); i++) days.push(shiftDay(firstDay, i));
    panel = <>
      <div class="calendar-tools">
        <strong>{format(day + 'T12:00Z', {month: 'long', year: 'numeric'}, 'UTC')}</strong>
        {total > 7 && <div class="calendar-nav">
          {([['left', 'Previous days', -7], ['right', 'Next days', 7]] as const).map(([name, label, delta]) =>
            <button type="button" class="icon-button quiet" key={name} aria-label={label} disabled={delta < 0 ? week === 0 : week + 7 >= total}
              onClick={() => chooseDay(shiftDay(firstDay, week + delta), week + delta)}><Icon name={name} /></button>)}
        </div>}
      </div>
      <div class="day-strip" hidden={total === 1} aria-label="Calendar days">
        {days.map((key, i) => {
          const count = ranges.filter(r => r && r.start < midnight(shiftDay(key, 1), zone) && r.end > midnight(key, zone)).length;
          return <button type="button" class="day" key={key} aria-label={longDate(key + 'T12:00Z', 'UTC')} aria-pressed={day === key}
            ref={b => { dayButtons.current[i] = b; }} onClick={() => chooseDay(key)} onKeyDown={listKeys(dayButtons.current, i, days.length)}>
            <span>{format(key + 'T12:00Z', {weekday: 'short'}, 'UTC')}</span>
            <strong>{Number(key.slice(-2))}</strong>
            <span class="day-dot" aria-hidden="true">{count ? '•'.repeat(Math.min(count, 3)) : ' '}</span>
          </button>;
        })}
      </div>
      <div class="calendar-caption"><strong>{longDate(day + 'T12:00Z', 'UTC')}</strong><span class="muted">{zone}</span></div>
      {availability && <div class="calendar-legend"><span class="free-key">Available</span><span class="busy-key">Busy</span></div>}
      {calendars.several && <ul class="calendar-legend calendar-keys" aria-label="Calendars">
        {calendars.legend.map(tag => <li class="calendar-key" key={tag.key} style={{'--calendar-color': tag.color}} title={tag.label}>{tag.label}</li>)}
      </ul>}
      {allDay.length ? <div class="all-day"><span class="eyebrow">All day</span>
        {allDay.map(s => <button type="button" class={'all-day-event' + tinted(s.entry).class} style={tinted(s.entry).style} key={s.key} aria-pressed={pressed(s.key)}
          ref={b => { slotButtons.current.set(s.key, b); }} onClick={() => show(s.entry, s.key)}>{s.entry.title || untitled}</button>)}
      </div> : null}
      {timeline || (!allDay.length && <Empty title={availability ? 'No hours in this window' : 'No events shared for this day'}
        message={availability ? 'Choose another day in the approved window.' : 'This view contains the current shared page only.'} icon="calendar" />)}
      {untimed}
      <p class="calendar-footnote"><Icon name="info" size={14} />{availability ? 'Only the approved time window is shown. Busy times carry no titles.'
        : busyOnly ? `Busy times only, without titles. Empty space does not establish availability for ${who}.`
        : `Shared events only. Empty space does not establish availability for ${who}.`}</p>
    </>;
  }

  const entry = selected?.entry;
  const entryAccount = entry ? accounts.labels[entries.indexOf(entry)] : undefined;
  const entryCalendar = entry ? calendars.tags[entries.indexOf(entry)] : undefined;
  // The calendar's own name, when the event says it; an account alone is the Account row.
  const calendarName = entryCalendar?.named ? entryCalendar.label : undefined;
  let meeting = null;
  if (entry?.meeting_url) {
    let url: string | undefined;
    try { const parsed = new URL(entry.meeting_url); if (parsed.protocol === 'https:') url = parsed.href; } catch { /* Display as inert text. */ }
    meeting = url && openLink ? <button type="button" class="quiet meeting-link" onClick={() => openLink(url!)}><Icon name="video" />Open meeting link</button>
      : <Row icon="link" label="Meeting link" value={entry.meeting_url} />;
  }
  return <>
    {title}
    <div class="calendar-shell" data-detail={String(open)}>
      <div class="calendar-panel">{panel}</div>
      <section class="event-detail" aria-label="Event details">
        {entry ? <>
          <BackButton label="Back to calendar" onClick={back} />
          <span class="eyebrow">{availability ? 'Availability details' : busyOnly ? 'Busy time' : 'Event details'}</span>
          <h3 tabIndex={-1} ref={heading}>{entry.title || untitled}</h3>
          {entry.status && <span class="status-pill">{entry.status}</span>}
          <Row icon="clock" label="When" value={describeTime(entry.time)} />
          <Row icon="pin" label="Location" value={entry.location} />
          {calendarName && <div class="detail-row calendar-row"><span class="calendar-dot" aria-hidden="true"
            style={calendars.several ? {'--calendar-color': entryCalendar!.color} : {}} /><div><span class="eyebrow">Calendar</span><p>{calendarName}</p></div></div>}
          <Row icon="mail" label="Account" value={entryAccount} />
          {entry.attendees?.length ? <Row icon="people" label="Guests" value={entry.attendees.join('\n')} /> : null}
          {entry.description && <div class="event-description"><span class="eyebrow">Notes</span><p><LinkedText text={entry.description} openLink={openLink} /></p></div>}
          {meeting}
          {availability && <p class="sharing-note">{entry.available ? 'Available in the approved time window.'
            : `${owner || 'The'}${owner ? '’s' : ''} calendar marks this time as busy. Event details were not requested.`}</p>}
          {busyOnly && <p class="sharing-note">{`${owner || 'The'}${owner ? '’s' : ''} calendar marks this time as busy. Only busy times were shared.`}</p>}
        </> : <Empty title={availability ? 'A closer look' : 'Your day, at a glance'}
          message={availability ? 'Select a time block for its details.' : 'Select an event to see time, guests and more.'} icon="calendar" />}
      </section>
    </div>
  </>;
}
