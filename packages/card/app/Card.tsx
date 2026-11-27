import { useLayoutEffect, useReducer } from "preact/hooks";

import { countWords, presentation, words } from "./presentation.ts";
import type { CardController, CardState } from "./controller.ts";
import { personName } from "./controller.ts";
import { Agent, Avatar, Ticket } from "./ui/brand.tsx";
import { Icon } from "./ui/icons.tsx";
import { Wordmark } from "./ui/wordmark.tsx";
import { brandName } from "./brand.ts";
import { Results, resultKind } from "./views/Results.tsx";
import { endsAt } from "./views/format.ts";

function useCard(controller: CardController) {
  const [, update] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => controller.subscribe(() => update(0)), [controller]);
  return controller.state;
}

function plural(count: number, one: string) { return `${count} ${one}${count === 1 ? '' : 's'}`; }

// Who shared the result, and the approval it carries.
function Provenance({state}: {state: CardState}) {
  const result = state.result!;
  const kind = resultKind(result.data, result.view);
  const records = result.data.records?.length ?? 0;
  const what: Record<string, string> = {
    'email.search': `shared ${plural(records, 'email')}`, 'calendar.events': `shared ${plural(records, 'event')}`,
    'calendar.availability': 'shared busy times', 'email.send': 'sent an email for you', 'calendar.create_event': 'added an event for you',
    'notes.search': `shared ${plural(records, 'document')}`, 'profile.read': 'shared contact details',
    'location.read': 'shared where they are',
    'tasks.list': `shared ${plural(records, 'task')}`,
    'documents.search': records === 1 ? 'shared a document' : `shared ${plural(records, 'document')}`,
    'documents.create': 'created a document for you', 'documents.append': 'added text to a document for you',
    'documents.replace': 'changed text in a document for you', 'documents.comment': 'commented on a document for you',
  };
  // The capability's own words, when the server sent them with the result.
  const said = countWords(words().shared, records);
  if (said && result.view.kind === presentation()?.capability.id) what[kind] = said;
  // Events with no titles at all are a busy-times-only read (calendar.read).
  if (kind === 'calendar.events' && records && result.data.records!.every(e => e.title == null)) what[kind] = 'shared busy times';
  // One line: who shared it, then the approval as a ticket at the end. On a
  // phone the ticket wraps under the sentence.
  return <header class="provenance">
    <Avatar person={state.owner} name="?" />
    <span class="provenance-copy"><strong>{personName(state.owner) || 'The owner'}</strong> {what[kind] || 'shared a result'}</span>
    <Ticket class="shared-badge">{state.savedCopy ? <><Icon name="download" size={13} />Saved copy</>
      : <><Icon name="check" size={13} />{`Approved${state.accessOnce ? ' · one use' : state.accessUntil ? ` · until ${endsAt(state.accessUntil)}` : ''}`}</>}</Ticket>
  </header>;
}

// Asked, approved, reviewed, shared. The approval step is a ticket.
function Steps({stage}: {stage?: string}) {
  const action = stage === 'action_review';
  const working = stage === 'starting' || stage === 'execution';
  const labels = ['Asked', 'Approved', working ? 'Working' : action ? 'Final check' : 'Review', working ? 'Ready' : action ? 'Done' : 'Shared'];
  const current = 2;
  return <ol class="steps" aria-label="Progress">
    {labels.map((label, i) => <li key={label} class={i < current ? 'done' : i === current ? 'current' : 'todo'} aria-current={i === current ? 'step' : undefined}>
      <span class={i === 1 ? "step-dot step-ticket" : "step-dot"}>{i < current ? <Icon name="check" size={12} /> : null}</span>{label}
    </li>)}
  </ol>;
}

export function Card({controller}: {controller: CardController}) {
  const state = useCard(controller);
  const succeeded = state.outcome === 'succeeded' && state.result;
  const loading = state.visual === 'waiting' && ['restoring', 'starting', 'execution'].includes(state.stage || '');
  const waitingResult = state.presentation === 'result' && state.visual === 'waiting' && ['starting', 'result_review', 'action_review', 'execution'].includes(state.stage || '');
  return <article id="card" aria-busy={loading && state.active} data-state={state.visual} data-active={String(state.active)} data-presentation={state.presentation} data-outcome={state.outcome}>
    {state.updateAvailable && <p id="app-update" role="status">{`A newer ${brandName()} card is available. Refresh the ${brandName()} connection's tools, then open a new chat. This card keeps its original version.`}</p>}
    {succeeded && <Provenance state={state} />}
    <div class="status-row">
      <span class="state-icon" aria-hidden="true">
        {loading ? <span id="loading-spinner" /> : <Agent id="waiting-icon" mood="look" />}
        <Agent id="complete-icon" mood="happy" />
        <Agent id="declined-icon" mood="down" />
        <Agent id="expired-icon" mood="sleep" />
        <Icon id="error-icon" name="alert" size={18} />
        <Icon id="stopped-icon" name="pause" size={18} />
      </span>
      <div class="status-copy" role="status"><h1 id="status">{state.title}</h1><p id="message">{state.message}</p></div>
    </div>
    {/* Confirming a held use, or allowing a blocked assistant, happens in Embassys. */}
    {state.link && controller.hostCapabilities()?.openLinks && <div class="page-link">
      <button type="button" id="page-link" class={state.link.primary ? "primary-link" : "quiet"} onClick={() => controller.openLink(state.link!.url)}>{state.link.label}</button>
      {state.link.primary && <span class="muted">This card carries on once you do.</span>}
    </div>}
    {waitingResult && <Steps stage={state.stage} />}
    <div id="results">{state.result && <Results key={state.result.key} data={state.result.data} view={state.result.view}
      openLink={controller.hostCapabilities()?.openLinks ? controller.openLink : undefined} details={controller.details}
      selectedContext={controller.selectedContext} owner={personName(state.owner)} />}</div>
    {/* A new reading only when the user asks: the card never takes one by itself. */}
    {state.locationRefresh && <div class="location-refresh">
      <button type="button" class="quiet" id="get-current-location" disabled={state.refreshing} onClick={controller.getCurrentLocation}>
        <Icon name="pin" size={14} />Get current location
      </button>
    </div>}
    <footer hidden={state.footerHidden}>
      <Wordmark />
      <span id="activity">{state.activity}</span>
      <button id="action" type="button" hidden={state.action.hidden} disabled={state.action.disabled} onClick={controller.act}>{state.action.label}</button>
    </footer>
    <p id="notice" role="status" data-tone={state.noticeTone}>{state.notice}</p>
  </article>;
}
