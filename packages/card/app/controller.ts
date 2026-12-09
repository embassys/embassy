import { CARD_MAP, mapImage } from "./map.ts";
import { CARD_PRESENTATION, presentation, takePresentation, words } from "./presentation.ts";
import { currentLocationCall, isLocationTemplate, offersCurrentLocation, readingExpired } from "./location.ts";
import { App, applyDocumentTheme, applyHostStyleVariables, applyHostFonts } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

import { PollingSchedule } from "./polling.ts";
import { RecordDetails } from "./details.ts";
import { ModelContext } from "./context.ts";
import { endingKey, ResultCache, resultSnapshot } from "./result-cache.ts";
import { CardVersion, loadedBuild } from "./version.ts";
import { accountRequiredCopy } from "./accounts.ts";
import { brandName } from "./brand.ts";
import { fromEmbassy } from "../src/embassy.ts";
import type { Continuation, Person, ResultData, SharedRecord, StatusValue, ToolResult, View } from "./types.ts";

export type CardVisual = "waiting" | "success" | "expired" | "closed" | "error" | "uncertain" | "paused" | "stopped" | "choice";
export type SelectedContext = (entry: SharedRecord, label: string, index: number, explicit: boolean) => void;

// Everything the card renders. The controller owns it; views only read it.
export type CardState = {
  presentation: "permission" | "result";
  visual: CardVisual;
  outcome?: string;
  stage?: string;
  active: boolean;
  title: string;
  message: string;
  notice: string;
  noticeTone?: "info" | "error";
  activity: string;
  footerHidden: boolean;
  action: { hidden: boolean; disabled: boolean; label: string };
  owner?: Person;
  accessUntil?: string;
  // A one-time approval: the card says so rather than showing its end date.
  accessOnce?: boolean;
  template?: string;
  savedCopy?: boolean;
  updateAvailable?: boolean;
  result?: { key: string; data: ResultData; view: View };
  // "Get current location": offered after a location read ends, while a new
  // reading is being asked for (refreshing), and never taken by the card itself.
  locationRefresh?: boolean;
  refreshing?: boolean;
  // A page in Embassys the user acts on, opened through the host: confirming
  // a use held for them, or the permission an assistant is blocked on.
  link?: { label: string; url: string; primary: boolean };
};

// What the card says when the user blocked this assistant and the owner isn't named.
const blockedEnding: [string, string] = ["Not for this assistant", "You’ve blocked this assistant from this permission. The owner hasn’t been asked again."];

const endings: Record<string, [string, string]> = {
  access: ["Sharing", `Permissions and saved links available through your ${brandName()} connection.`],
  revoked: ["Permission revoked", "This grant no longer permits access."],
  permission_inactive: ["Permission unavailable", "This permission is no longer usable. Return to your assistant to review access."],
  connection_unavailable: ["Account disconnected", "Your permission is still approved. The owner needs to reconnect the same account before access can resume."],
  result_unavailable: ["Result unavailable", "This status check could not retrieve the result. Losing access does not undo a completed action. Ask your assistant to check the last known execution state before retrying."],
  approved: ["Permission approved", "Return to your assistant to run the template with your inputs. This status check does not run your request."],
  approval_required: ["Permission required", "Ask your assistant to request access from the owner."],
  succeeded: ["Ready", "The owner-approved result is below."],
  denied: ["Request declined", "The owner did not approve this request."],
  // An action tool's word for a denied request.
  declined: ["Request declined", "The owner did not approve this request."],
  rejected: ["Review declined", "The owner did not approve the final review."],
  expired: ["Request expired", "This request is no longer available."],
  withdrawn: ["Request withdrawn", "This request has been closed."],
  unknown: ["Outcome not confirmed", "The action may have completed. Ask your assistant to check before trying again."],
  failed: ["Request failed", "Return to your assistant to review what happened."],
  // Following an action tool's request found it closed: the call asked again.
  replaced: ["Request no longer open", "This request was declined, withdrawn or ran out before approval."],
  // The user blocked this assistant on the permission that covers the call
  // (since 2026-10-13). Nothing was read or sent and the owner was not asked;
  // the title and message name the owner when the result does (blockedCopy).
  assistant_blocked: blockedEnding,
  // A write under a permission covering several of the owner's accounts, sent
  // without naming one. Nothing ran; the assistant asks and calls again.
  account_required: accountRequiredCopy(undefined),
  // A write naming attachments whose bytes have not been uploaded yet (D271).
  upload_required: ["Uploading attachments", "Your assistant is uploading the attachment files before sending."],
};

// Friendly template names, as in the owner's web app. Unknown templates show none.
// Keyed by the contract id before "@version"; the version is not shown.
const templateNames: Record<string, string> = {
  "calendar.availability": "Busy times", "calendar.events": "Calendar events", "calendar.create_event": "Add one event",
  "email.from": "Email from certain senders", "outlook.email_from": "Email from certain senders",
  "email.to": "Email to certain addresses", "email.search": "Email search", "email.send": "Send one email",
  "notes.search": "Find documents",
  "profile.email": "Contact details",
  // The contracts behind the action tools.
  "email.query": "Read email matching a search", "email.send_to": "Send email to a recipient",
  "calendar.read": "Read calendar", "calendar.write": "Add calendar events", "location.read": "Read location",
  "docs.search": "Find documents matching a search", "docs.create": "Create a document",
  "docs.append": "Add text to a document", "docs.replace": "Change text in a document", "docs.comment": "Comment on a document",
};

// The action tools ask and act in one call. Their waiting answers carry no
// template, so the card names the contract from the tool it follows.
const actionContracts: Record<string, string> = {
  read_email: "email.query", send_email: "email.send_to", read_calendar: "calendar.read",
  write_calendar: "calendar.write", read_location: "location.read", read_doc: "docs.search",
  // write_doc runs one contract per kind of write, named by its action.
  "write_doc.create": "docs.create", "write_doc.append": "docs.append", "write_doc.replace": "docs.replace", "write_doc.comment": "docs.comment",
};
/** The contract an action tool's call runs: write_doc's depends on its action. */
export function actionContract(repeat: Continuation | undefined) {
  if (!repeat) return undefined;
  const key = repeat.tool === "write_doc" && typeof repeat.arguments.action === "string" ? "write_doc." + repeat.arguments.action : repeat.tool;
  return Object.hasOwn(actionContracts, key) ? actionContracts[key] : undefined;
}

// A continuation the card follows by calling the named tool again with the
// same arguments: any tool but the generic resume_request, whose saved
// request is followed through the status tools instead. Calling an action
// tool again reports waiting (never a second request for the same pending
// one), the held review, or runs once approved.
export function repeatable(continuation: unknown): Continuation | undefined {
  const value = continuation as Continuation | undefined;
  return !!value && typeof value === "object" && typeof value.tool === "string" && value.tool !== "resume_request"
    && !!value.arguments && typeof value.arguments === "object" && !Array.isArray(value.arguments) ? value : undefined;
}
// "Continue in chat" for an action tool's card. These tools have no status
// tool beside them, so "summarize execution X" would leave the assistant with
// nothing it could call. Following the request with the same tool returns
// this outcome and never runs it again.
const handoffOutcomes: Record<string, string> = {
  succeeded: "is complete", declined: "was declined", rejected: "was not approved at the final check",
  expired: "has expired", failed: "failed", unknown: "may have completed, but its outcome isn’t confirmed",
  result_unavailable: "completed earlier",
};
export function actionHandoff(repeat: Continuation, requestId: string | undefined, executionId: string | undefined, outcome: string | undefined) {
  const tool = repeat.tool, follow = requestId || (typeof repeat.arguments.request_id === "string" ? repeat.arguments.request_id : undefined);
  const what = (outcome && Object.hasOwn(handoffOutcomes, outcome) ? handoffOutcomes[outcome] : "has finished");
  if (!follow) return `My ${brandName()} ${tool} call ${what}${executionId ? ` (execution ${executionId})` : ""}. Please summarize the result it returned.`;
  return `My ${brandName()} ${tool} request ${follow} ${what}. Please call ${tool} with request_id ${follow} and the same inputs as before to get the outcome; following the request returns it without running it again.`;
}
export function templateName(template?: string | null) {
  return template ? templateNames[template.split("@")[0] ?? template] ?? words().name : undefined;
}
export function personName(person?: Person) { return person?.display_name || (person?.handle ? "@" + person.handle : undefined); }

function loadingCopy(template: string | undefined, starting = false): [string, string] {
  // The capability's own words, when the server sent them with the result.
  const said = starting ? words().preparing ?? words().loading : words().loading;
  if (said) return [said.title, said.detail];
  switch (template?.split("@")[0]) {
    case "email.search": case "email.from": case "email.to": case "outlook.email_from": case "email.query":
      return ["Loading emails", "Permission approved. Fetching your emails."];
    case "calendar.events": case "calendar.read": return ["Loading events", "Permission approved. Fetching your calendar events."];
    case "location.read": return ["Asking for location", "Permission approved. Waiting for their device to answer."];
    case "calendar.availability": return ["Loading busy times", "Permission approved. Checking the requested time window."];
    case "notes.search": case "docs.search": return ["Loading documents", "Permission approved. Fetching your documents."];
    case "docs.create": return starting ? ["Preparing document", "Permission approved. Preparing the document."]
      : ["Creating document", "Permission approved. Waiting for confirmation that the document was created."];
    case "docs.append": case "docs.replace": return starting ? ["Preparing change", "Permission approved. Preparing the change to the document."]
      : ["Changing document", "Permission approved. Waiting for confirmation that the document was changed."];
    case "docs.comment": return starting ? ["Preparing comment", "Permission approved. Preparing the comment."]
      : ["Adding comment", "Permission approved. Waiting for confirmation that the comment was added."];
    case "profile.email": return ["Loading contact details", "Permission approved. Fetching the shared contact details."];
    case "email.send": case "email.send_to": return starting ? ["Preparing email", "Permission approved. Preparing your email."]
      : ["Sending email", "Permission approved. Waiting for confirmation that your email was sent."];
    case "calendar.create_event": case "calendar.write": return starting ? ["Preparing event", "Permission approved. Preparing your event."]
      : ["Adding event", "Permission approved. Waiting for confirmation that your event was added."];
    default: return ["Running your request", "Permission approved. Waiting for your result."];
  }
}

// What a template reads, after a name: "Riley’s calendar".
function thingOf(template: string | undefined) {
  const kind = presentation()?.kind?.display_name;
  if (kind) return kind.toLowerCase();
  const id = template?.split("@")[0] || "";
  if (id.startsWith("email.") || id.startsWith("outlook.")) return "email";
  if (id.startsWith("calendar.")) return "calendar";
  if (id.startsWith("location.")) return "location";
  if (id.startsWith("profile.")) return "contact details";
  if (id.startsWith("notes.") || id.startsWith("docs.")) return "documents";
  return undefined;
}
function possessive(name: string) { return name.endsWith("s") ? name + "’" : name + "’s"; }
function firstName(name: string | undefined) { return name?.split(/\s+/)[0] || name; }

// The Embassys page a result points the user to, when it names one.
export function pageLink(value: StatusValue): CardState["link"] {
  const url = (u: unknown) => typeof u === "string" && /^https?:\/\//.test(u) ? u : undefined;
  const review = value.checked_by === "you" && value.status === "pending_review" ? url(value.review_url) : undefined;
  if (review) return {label: "Check and confirm", url: review, primary: true};
  const permission = value.status === "assistant_blocked" ? url(value.permission_url) : undefined;
  if (permission) return {label: `Change in ${brandName()}`, url: permission, primary: false};
  return undefined;
}

// The user set this assistant to Blocked on the permission (assistant_blocked).
export function blockedCopy(owner: string | undefined, template: string | undefined): [string, string] {
  const first = firstName(owner), thing = thingOf(template);
  if (!first) return blockedEnding;
  return [`You’ve blocked this assistant from ${possessive(first)} ${thing || "permission"}`,
    `${first} shares it with you; you chose not to let this assistant use it. ${first} hasn’t been asked again. You can allow it on the permission’s page in ${brandName()}.`];
}

// The user set this assistant to Ask me: each use waits for them (checked_by "you").
export function yoursCopy(stage: string | undefined, owner: string | undefined): [string, string] {
  const first = firstName(owner);
  return stage === "action_review"
    ? ["Waiting for you", `You asked to confirm what this assistant does before it does it. Nothing has happened yet. This card carries on once you confirm it in ${brandName()}.`]
    : ["Waiting for you", `You asked to see what this assistant gets${first ? " from " + first : ""} before it gets it. Nothing has been shared with it yet. This card carries on once you confirm it in ${brandName()}.`];
}

// What a Google Docs request asks the owner to approve, after "to approve".
function approving(template: string | undefined) {
  if (words().approving) return " " + words().approving;
  switch (template?.split("@")[0]) {
    case "docs.search": return " this document search";
    case "docs.create": return " this new document";
    case "docs.append": case "docs.replace": return " this change";
    case "docs.comment": return " this comment";
    default: return "";
  }
}

function stageCopy(stage: string | undefined, owner: string | undefined, template: string | undefined, status?: string, yours = false): [string, string] | undefined {
  const who = owner || "The owner";
  const what = templateName(template);
  if (yours && (stage === "result_review" || stage === "action_review")) return yoursCopy(stage, owner);
  switch (stage) {
    // An action tool's request: the owner has been notified and decides.
    case "permission": return [owner ? `Waiting for ${owner}${status === "waiting" ? " to approve" + approving(template) : ""}` : "Waiting for permission",
      `Request sent to ${owner || "the owner"}` + (what ? ` · ${what}` : "") + "."];
    case "result_review": return [owner ? `${owner} is reviewing the results` : "Waiting for result review",
      `Permission granted. ${who} is choosing what to share before anything reaches this chat.`];
    case "action_review": return [owner ? `${owner} is checking the action` : "Waiting for action review",
      `Permission granted. Nothing happens until ${owner || "the owner"} approves it.`];
    case "execution": return loadingCopy(template);
  }
}

// The owner's account is still connected but its provider asked them to sign
// in again (connector status needs_reauth). Other codes mean reconnecting.
const signInAgain: [string, string] = ["Account needs signing in",
  "Your permission is still approved. The owner needs to sign in to the same account again before access can resume."];
// The provider changed a tool Embassys reviewed; it stops before reading or
// running anything until the change is checked.
const providerChanged: [string, string] = ["Request failed",
  `The service changed how it works. ${brandName()} stopped the request until the change is checked; nothing was shared or changed.`];
// The owner disconnected this assistant (or its access ended); every call says
// how they allow it again, in a link the assistant relays.
const assistantDisconnected: [string, string] = ["Assistant disconnected",
  `You disconnected this assistant from ${brandName()}. Open the link it shows, tap Allow, then ask again.`];
const assistantExpired: [string, string] = ["Assistant access ended",
  `This assistant's access to ${brandName()} has ended. Open the link it shows, tap Allow, then ask again.`];
function reauthCode(code: unknown) {
  return code === "connection_inactive:needs_reauth" || code === "reauth_required";
}

// The server flattens provider text in structuredContent, which the model
// reads. The records as the owner approved them arrive under this _meta key,
// which hosts give the App and not the model.
export const CARD_RECORDS = "ai.embassys/records";

export function unpack(original: ToolResult): StatusValue {
  // Older Embassy tool results in the card's shapes (src/embassy.ts).
  const result = fromEmbassy(original);
  if (result.isError) throw Error("We couldn’t check this request. Try again to resume updates.");
  const value = (result.structuredContent || JSON.parse(result.content?.find(c => c.type === "text")?.text || "{}")) as StatusValue;
  takePresentation(result._meta?.[CARD_PRESENTATION]);
  return withMap(withOriginals(value, result._meta?.[CARD_RECORDS]), result._meta?.[CARD_MAP]);
}

// The card's own field, like `written`: the model never sees the map URLs.
function withMap(value: StatusValue, map: unknown): StatusValue {
  const image = value.data && typeof value.data.latitude === "number" ? mapImage(map) : undefined;
  return image ? {...value, data: {...value.data, map_image: image}} : value;
}

// The receipt fields that name what each action wrote, by receipt status. A
// Google Docs write names its document; a comment's record is that document's.
const RECEIPTS: Record<string, string[]> = {sent: ["message_id"], created: ["event_id", "document_id"],
  edited: ["document_id"], commented: ["document_id"]};

// Display the original record and keep the flattened one beside it for model
// context. Paired by position and checked by id; anything that does not line
// up keeps the flattened record, which is always safe to show. A completed
// action has no records: its one original is what it wrote, paired with its
// receipt by id, and without it the card shows the receipt alone.
export function withOriginals(value: StatusValue, originals: unknown): StatusValue {
  const data = value.data, receipt = data && typeof data.status === "string" && Object.hasOwn(RECEIPTS, data.status)
    ? RECEIPTS[data.status]?.find(field => typeof data[field] === "string") : undefined;
  if (value.status === "succeeded" && data && receipt && !data.records && Array.isArray(originals) && originals.length === 1) {
    const written = originals[0] as SharedRecord | null;
    if (written && typeof written === "object" && !Array.isArray(written) && typeof data[receipt] === "string" && written.id === data[receipt])
      return {...value, data: {...data, written}};
    return value;
  }
  const records = value.data?.records;
  if (!Array.isArray(originals) || !Array.isArray(records) || originals.length !== records.length) return value;
  const merged = records.map((plain, i) => {
    const original = originals[i] as SharedRecord | null;
    return original && typeof original === "object" && original.id === plain.id ? {...original, plain} : plain;
  });
  return {...value, data: {...value.data, records: merged}};
}

// What the model may see of a record: the server's flattened copy, with an
// HTML-only body offered as its plain text and raw markup never attached.
export function modelRecord(entry: SharedRecord): SharedRecord {
  const {detailExecution: _execution, detailIndex: _index, plain, ...record} = entry;
  const source = plain || record;
  const {body_html, plain: _nested, ...text} = source;
  if (typeof body_html === "string" && text.body_text == null) {
    text.body_text = plain ? body_html : plainText(body_html);
  }
  return text;
}

function plainText(html: string) {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  body.querySelectorAll("script, style, template, noscript").forEach(node => node.remove());
  return (body.textContent || "").replace(/\s+/g, " ").trim();
}

export class CardController {
  app: App;
  polling = new PollingSchedule();
  modelContext: ModelContext;
  details: RecordDetails;
  listeners = new Set<() => void>();
  state: CardState = {
    presentation: "result", visual: "waiting", active: false, title: "Checking request",
    message: "Looking for the latest update.", notice: "", activity: "Connecting…", footerHidden: false,
    action: {hidden: true, disabled: false, label: "Continue in chat"},
  };
  stage: string | undefined; expiresAt: string | undefined; outcome: string | undefined;
  requestId: string | undefined; executionId: string | undefined;
  /** The tool result this card first showed, which its ending is remembered by (`endingKey`). */
  origin: string | undefined;
  continuation: StatusValue["continuation"];
  // An action tool's own call, repeated to follow its request (see repeatable).
  repeat: Continuation | undefined; requestExpiresAt: string | undefined;
  terminal = false; timer: ReturnType<typeof setTimeout> | undefined; busy = false; stopped = false;
  ready = false; disposed = false; lastCheckAt = -Infinity; resultKey: string | undefined; contextUpdate: Promise<unknown> | undefined;
  sent = false; permissionCard = false; owner: Person | undefined;
  receivedInitialResult = false; restoring = false;
  cache = new ResultCache(); savedResult: StatusValue | undefined;
  version: CardVersion;
  inputCursor: string | undefined; emptyPageId: string | undefined;
  // The tool's own arguments, as the host sent them: a location read that
  // returned at once has no continuation to take its target from.
  toolInput: Record<string, unknown> | undefined;

  constructor(app: App) {
    this.app = app;
    this.version = new CardVersion(loadedBuild(),
      (uri, signal) => app.readServerResource({uri}, {signal, timeout:5000}),
      updateAvailable => this.set({updateAvailable}));
    this.modelContext = new ModelContext(app, () => this.set({notice: "Removed from chat context."}));
    this.details = new RecordDetails(app, unpack, (index, detail) => {
      const snapshot = this.savedResult, record = snapshot?.data?.records?.[index];
      if (!snapshot || !record || !detail.record) return;
      Object.assign(record, detail.record, {detailExecution: detail.execution_id,
        detailIndex: detail.execution_id === this.executionId ? index : 0});
      const states = snapshot.view!.record_details || [];
      snapshot.view!.record_details = [...states.filter(item => item.index !== index), {index, state:"loaded"}];
      if (!this.cache.save(snapshot)) this.set({notice: "This client could not save the opened item for reopening."});
    });
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  set(patch: Partial<CardState>) {
    if (patch.notice !== undefined && patch.noticeTone === undefined) patch.noticeTone = "error";
    Object.assign(this.state, patch); this.listeners.forEach(l => l());
  }
  hostCapabilities() { return this.app.getHostCapabilities(); }

  receive(value: StatusValue) {
    if (this.disposed || (value.request_id && this.requestId && value.request_id !== this.requestId)) return;
    if (value.execution_id && value.execution_id === this.emptyPageId) return;
    const first = !this.receivedInitialResult;
    this.receivedInitialResult = true;
    if (first) this.origin = endingKey(value);
    // Some hosts reuse the same iframe for consecutive calls. An empty tail
    // page ends pagination; it must not erase the page that supplied its cursor.
    const cursor = value.view?.previous_cursor || this.inputCursor;
    const previous = cursor && (this.savedResult?.data?.next_cursor === cursor
      ? this.savedResult : this.cache.beforeCursor(cursor));
    if (value.status === "succeeded" && value.execution_id && previous
      && value.execution_id !== previous.execution_id && Array.isArray(value.data?.records) && !value.data.records.length
      && previous.data?.records?.length && !value.data.next_cursor
      && JSON.stringify(value.owner) === JSON.stringify(previous.owner)
      && value.view?.kind === previous.view?.kind && value.template === previous.template
      && JSON.stringify(value.view?.window) === JSON.stringify(previous.view?.window)) {
      const retained = resultSnapshot(previous);
      retained.data!.next_cursor = null;
      this.emptyPageId = value.execution_id;
      this.render(retained, first || this.state.savedCopy);
      this.set({notice:"No more results. The previous page is still shown.", noticeTone:"info"});
      return;
    }
    // A host can replay the original success more than once. It lacks bodies
    // opened later, so keep the restored copy rather than replacing it.
    if (!first && this.state.savedCopy && value.status === "succeeded" && value.execution_id === this.executionId) return;
    const repeat = repeatable(value.continuation);
    const originalRequest = value.stage === "permission" && (repeat ? value.status === "waiting"
      : ["pending", "approved"].includes(value.status)
        && value.continuation?.tool === "resume_request" && value.continuation.arguments.request_id === value.request_id);
    if (first && (originalRequest || (value.execution_id && ["succeeded", "pending_review", "running", "expired"].includes(value.status)))) {
      const saved = this.cache.load({request_id: value.request_id || this.requestId,
        execution_id: value.execution_id || this.executionId});
      // Keep the follow's own arguments: "Get current location" names the same person.
      if (saved) { if (repeat) this.repeat = repeat; this.render(saved, true); return; }
    }
    // Calling an action tool again after its request ended would ask again,
    // or repeat a read. A replayed card shows the outcome it already saw.
    if (first && repeat) {
      // By this call's own read, not the request: a permission's earlier read ended, not this one.
      const ended = this.cache.ended([this.origin]);
      if (ended) { this.repeat = repeat; this.render(ended, false, true); return; }
    }
    // Hosts replay the original tool result on remount, even after this card
    // has completed. Resolve the durable request before showing its decision.
    if (first && originalRequest) {
      this.requestId = value.request_id;
      if (repeat) { this.repeat = repeat; this.details.repeat = true; this.requestExpiresAt = value.request_expires_at ?? undefined; }
      else this.continuation = value.continuation;
      this.owner = value.owner;
      this.permissionCard = true;
      this.restoring = true;
      this.set({presentation: "permission", stage: "restoring", visual: "waiting", title: "Restoring request",
        message: "Checking the saved request and any results.", owner: this.owner, template: value.template || this.actionTemplate()});
      this.updateActivity(); this.schedule(0);
      return;
    }
    if (this.restoring && value.stage === "permission") return;
    this.render(value);
  }

  updateActivity() {
    const active = this.ready && !this.disposed && !this.stopped && !this.terminal && !document.hidden;
    const action = this.state.action;
    let activity: string;
    if (this.disposed) activity = "Updates stopped";
    else if (this.stopped) activity = "Updates paused";
    else if (this.terminal) activity = this.outcome === "account_required" ? "Answer in chat"
      : this.outcome === "upload_required" ? "Uploading in chat"
      : this.hostCapabilities()?.message ? (this.outcome === "succeeded" ? "Request complete" : this.outcome === "access" ? "Current when shown" : "Updates stopped") : "Return to chat to continue";
    else if (document.hidden) activity = "Updates paused while away";
    else {
      const delay = Math.ceil(this.polling.delay(this.expiresAt) / 1000);
      const interval = delay >= 60 && delay % 60 === 0 ? `${delay / 60} minutes` : `${delay} seconds`;
      activity = this.busy ? "Checking for updates…" : `Checks every ${interval} · refreshes on return`;
    }
    // Waiting permission cards stay compact. A resumed execution switches to
    // the result presentation with review progress and chat handoff.
    this.set({active, activity, footerHidden: this.permissionCard && action.hidden});
  }

  actionTemplate() { return actionContract(this.repeat); }

  render(input: StatusValue, savedCopy = false, remembered = false) {
    let value = input;
    // A grant description (describe_grant) is an access listing. Lifecycle
    // envelopes always carry a stage, which a description never does: an
    // offline account refused by execute_template names its grant_id and
    // template but is a connection_unavailable status.
    if (Array.isArray(value.grants) || (value.grant_id && value.template && !value.request_id && !value.stage)) {
      value = {status:"access", terminal:true, stage:"complete", data:value as ResultData, view:{kind:"access"}};
    }
    if (this.disposed || (value.request_id && this.requestId && value.request_id !== this.requestId)) return;
    if (this.executionId && value.stage === "permission") return;
    this.restoring = false;
    if (repeatable(value.continuation)) {
      this.repeat = repeatable(value.continuation);
      this.details.repeat = true;
    } else if (value.continuation?.tool === "resume_request" && value.continuation.arguments.request_id === value.request_id) {
      this.continuation = value.continuation;
    }
    // A definitive returned status ends the wait even if a host omits the
    // redundant terminal flag. An older pending response must not reopen it.
    const resumeAfterApproval = value.status === "approved" && !!this.continuation;
    // A status this card does not know, with nothing to check it by, cannot
    // be followed: show it as finished rather than spinning with no next call.
    const followable = !!(value.request_id || value.execution_id || value.review_id || this.requestId || this.executionId);
    const isTerminal = !resumeAfterApproval && (value.terminal === true || Object.hasOwn(endings, value.status) || !followable);
    if (this.terminal && !isTerminal) return;
    this.requestId = value.request_id || this.requestId;
    this.executionId = value.execution_id || value.review_id || this.executionId;
    // A lapsed reading ended a result, not a request: it is not a permission card.
    this.permissionCard = !resumeAfterApproval && !readingExpired(value)
      && (value.stage === "permission" || (this.permissionCard && !this.executionId && value.status !== "access"));
    this.owner = value.owner || this.owner;
    this.terminal = isTerminal;
    this.outcome = value.status;
    if (this.stage !== value.stage) { this.stage = value.stage; this.polling.reset(); }
    // Null means no deadline, as on a permission with no end date.
    this.expiresAt = value.expires_at ?? undefined;
    if (value.stage === "permission" && value.request_expires_at !== undefined) this.requestExpiresAt = value.request_expires_at ?? undefined;
    const template = value.template || this.actionTemplate() || this.state.template;
    this.stopped = false;
    const ownerName = personName(this.owner);
    // A connector that needs signing in again is not a disconnected account.
    const ending = value.status === "connection_unavailable" && reauthCode(value.code) ? signInAgain
      : value.status === "failed" && value.code === "provider_contract_changed" ? providerChanged
      : value.status === "failed" && value.code === "assistant_disconnected" ? assistantDisconnected
      : value.status === "failed" && value.code === "assistant_expired" ? assistantExpired
      : value.status === "account_required" ? accountRequiredCopy(value.code, ownerName, value as Record<string, unknown>)
      : value.status === "assistant_blocked" ? blockedCopy(ownerName, template)
      : Object.hasOwn(endings, value.status) ? endings[value.status] : undefined;
    let [title, message] = this.terminal ? (ending || ["Request finished", "Return to your assistant to continue."])
      : (stageCopy(value.stage, ownerName, template, value.status, value.checked_by === "you") || ["Checking request", "Looking for the latest update."]);
    if (resumeAfterApproval) {
      [title, message] = loadingCopy(template, true);
    }
    // Following a location request after the service dropped its reading
    // (about ten minutes): nothing is kept, so there is nothing to show again.
    if (readingExpired(value)) {
      title = "This reading is no longer available";
      message = `${brandName()} keeps a reading only for a few minutes, and this device has no saved copy. Nothing new was asked for.`;
    }
    // A location read whose phone did not answer in time (about 25 seconds).
    if (value.status === "failed" && value.code === "location_unavailable") {
      title = "Their device didn’t answer";
      message = `${ownerName ? ownerName + "’s" : "Their"} device did not share a location in time. Nothing was shared. Ask in chat to try again.`;
    }
    if (this.permissionCard && this.terminal) {
      const who = ownerName || "The owner";
      const descriptions: Record<string, string> = {
        approved: `${who} approved your request.`,
        denied: `${who} declined your request. Nothing was shared.`,
        declined: `${who} declined your request. Nothing was shared.`,
        replaced: `This request was declined, withdrawn or ran out before approval. Checking it again sent ${ownerName || "the owner"} a new request; ask in chat whether to keep it.`,
        expired: "No decision before the request expired.",
        withdrawn: "Your permission request was withdrawn.",
        failed: "Your permission request could not be completed.",
      };
      // A changed provider tool, or an assistant's ended access, says why on either card.
      if (!(ending && [providerChanged, assistantDisconnected, assistantExpired].includes(ending)) && value.status !== "assistant_blocked")
        message = descriptions[value.status] ?? message;
    }
    if (value.status === "result_unavailable" && value.last_known_status === "succeeded") {
      message = "This request previously completed. Its result is currently unavailable. Losing access does not undo it; ask your assistant to check this execution before repeating any action.";
    }
    const endState: Record<string, CardVisual> = {approved:"success", access:"success", succeeded:"success", expired:"expired", failed:"error", unknown:"uncertain", result_unavailable:"uncertain", account_required:"choice", upload_required:"choice"};
    const patch: Partial<CardState> = {
      presentation: this.permissionCard ? "permission" : "result", outcome: this.outcome, stage: resumeAfterApproval ? "starting" : value.stage,
      visual: this.terminal ? (Object.hasOwn(endState, value.status) ? endState[value.status]
        : Object.hasOwn(endings, value.status) ? "closed" : "stopped") : "waiting", title, message, notice: "",
      owner: this.owner, accessUntil: value.access_until || this.state.accessUntil,
      accessOnce: value.access_once ?? this.state.accessOnce, template,
      savedCopy, refreshing: false,
      locationRefresh: this.terminal && isLocationTemplate(template) && offersCurrentLocation(value) && !!this.currentLocationCall(),
      link: pageLink(value),
    };
    const key = JSON.stringify(value);
    if (key !== this.resultKey) {
      this.details.reset(value.execution_id);
      const choice = value.status === "account_required";
      const data = ["succeeded", "access"].includes(value.status) ? value.data
        : choice ? {accounts: Array.isArray(value.accounts) ? value.accounts : []} : undefined;
      patch.result = data ? {key, data, view: choice ? {kind: "account_required"} : value.view || {}} : undefined;
      if (value.status === "succeeded" && value.execution_id && data) {
        this.savedResult = resultSnapshot({...value, request_id:this.requestId, owner:this.owner});
        if (savedCopy) patch.message = "Showing a saved copy of the results received on this device.";
        else if (this.cache.save(this.savedResult)) {
          patch.notice = "Saved on this device."; patch.noticeTone = "info";
        } else patch.notice = "Results are shown, but this client could not save a copy for reopening.";
      } else this.savedResult = undefined;
      this.resultKey = key;
      if (this.terminal && this.hostCapabilities()?.updateModelContext) {
        this.contextUpdate = this.modelContext.publish({request_id:this.requestId, execution_id:this.executionId,
          status:value.status, stage:value.stage, record_count:value.data?.records?.length,
          next_cursor:value.data?.next_cursor, ...(savedCopy ? {result_source:"saved_copy"} : {})}, `${brandName()} request status`, "status");
      }
    }
    // Remember how an action tool's request ended, so a replayed card does not
    // call the tool again: that would ask again or repeat the read.
    if (this.repeat && this.terminal && !savedCopy && !remembered) this.cache.end([this.origin], value);
    // An access list answers the question already being discussed in chat.
    patch.action = {
      // Choosing an account or uploading attachments is handled by the assistant in chat, not a button here.
      hidden: this.permissionCard || !this.terminal || this.outcome === "access" || this.outcome === "account_required" || this.outcome === "upload_required" || !this.hostCapabilities()?.message,
      label: this.sent ? "Added to chat" : "Continue in chat", disabled: this.sent,
    };
    this.set(patch);
    this.updateActivity();
    this.schedule();
  }

  // Passed to result views: attaches only the record the user selected.
  selectedContext: SelectedContext = (entry, label, index, explicit) => {
    // HTML is for the reading pane. Model attachments carry the server's
    // flattened text, including a plain-text body for an HTML-only email.
    const {detailExecution, detailIndex} = entry, record = modelRecord(entry);
    const selected = {execution_id:detailExecution || this.executionId,
      ...(index >= 0 ? {record_index:detailIndex ?? index} : {}), record};
    const key = `${this.executionId}:${index >= 0 ? index : JSON.stringify(record)}`;
    this.contextUpdate = explicit ? this.modelContext.publish(selected, label, key, true) : this.modelContext.detail(selected, label, key);
  };

  openLink = (url: string) => {
    this.app.openLink({url}).then(reply => { if (reply.isError) throw Error("Link rejected"); })
      .catch(() => this.set({notice: "Your client could not open this link."}));
  };

  /** The fresh read behind "Get current location", when this host can make it. */
  currentLocationCall() {
    if (!this.hostCapabilities()?.serverTools) return undefined;
    return currentLocationCall(this.repeat, this.toolInput);
  }

  // A new reading is the user's choice: called only from the button. It is a
  // fresh read_location call -- no request_id -- followed like any other: the
  // reading at once, waiting for a new approval, or a review.
  getCurrentLocation = async () => {
    const call = this.currentLocationCall();
    if (!call || this.disposed || this.busy || this.state.refreshing) return;
    clearTimeout(this.timer);
    Object.assign(this, {requestId: undefined, executionId: undefined, continuation: undefined, terminal: false,
      outcome: undefined, stage: undefined, resultKey: undefined, savedResult: undefined, emptyPageId: undefined,
      restoring: false, sent: false, permissionCard: false, stopped: false,
      repeat: {tool: call.name, arguments: call.arguments}});
    this.details.repeat = true;
    this.polling.reset();
    this.set({refreshing: true, visual: "waiting", stage: "starting", title: "Asking for location",
      message: "Asking their device where it is now.", notice: "", result: undefined, locationRefresh: false,
      savedCopy: false, action: {...this.state.action, hidden: true}});
    this.busy = true;
    this.updateActivity();
    try {
      const value = unpack(await this.app.callServerTool(call) as ToolResult);
      this.busy = false;
      this.render(value);
    } catch (error) {
      this.busy = false;
      this.set({refreshing: false});
      if (!this.disposed) this.fail(error as Error);
    } finally { this.updateActivity(); this.schedule(); }
  };

  canCheck() {
    return this.ready && (this.requestId || this.executionId || this.repeat) && !this.terminal && !this.stopped && !this.disposed && !document.hidden;
  }
  schedule(delay = this.restoring || (this.outcome === "approved" && this.continuation) ? 0 : this.polling.delay(this.expiresAt)) {
    clearTimeout(this.timer);
    if (this.canCheck() && !this.busy) this.timer = setTimeout(() => this.check(), delay);
  }
  fail(error: Error) {
    // A late transport failure cannot replace a result already returned by the
    // host, just as an older pending response cannot start the spinner again.
    if (this.disposed || this.terminal) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.set({
      visual: "paused", title: this.restoring ? "Could not restore request" : "Could not check status",
      message: this.restoring ? "Retry to restore the saved request and its existing execution."
        : this.permissionCard ? "Retry to check for a decision. Your request is unaffected." : "The latest status is unavailable. Retry to check this request again.",
      notice: this.permissionCard ? "" : error.message || "We couldn’t check this request. Try again.",
      action: {hidden: false, disabled: false, label: "Retry"},
    });
    this.updateActivity();
  }
  async check() {
    if (!this.canCheck() || this.busy) return;
    clearTimeout(this.timer);
    // Past its deadline a request has lapsed, and calling the action tool
    // again would send a new one. The server's later answer is not needed.
    if (this.repeat && !this.executionId && Date.parse(this.requestExpiresAt ?? "") <= Date.now()) {
      this.render({status: "expired", stage: "permission", terminal: true, request_id: this.requestId, owner: this.owner});
      return;
    }
    this.busy = true;
    this.lastCheckAt = performance.now();
    this.updateActivity();
    try {
      const result = await this.app.callServerTool(this.repeat
        ? { name: this.repeat.tool, arguments: this.repeat.arguments }
        : this.executionId
        ? { name: "get_execution_status", arguments: { execution_id: this.executionId } }
        : (this.restoring || this.outcome === "approved") && this.continuation
          ? { name: "resume_request", arguments: this.continuation.arguments }
          : { name: "get_request_status", arguments: { request_id: this.requestId } });
      let value = unpack(result as ToolResult);
      // The followed request ended unapproved, so the repeated call asked
      // again. Say so once and stop, rather than following the new request.
      if (this.repeat && !this.executionId && this.requestId && value.request_id && value.request_id !== this.requestId)
        value = {status: "replaced", stage: "permission", terminal: true, request_id: this.requestId, owner: value.owner || this.owner};
      if (this.stage === value.stage) this.polling.completed();
      this.render(value);
    } catch (error) { if (!this.disposed) this.fail(error as Error); }
    finally { this.busy = false; this.updateActivity(); this.schedule(); }
  }
  refreshOnReturn = () => {
    this.checkVersion();
    this.details.focus();
    clearTimeout(this.timer);
    this.updateActivity();
    if (!this.canCheck() || this.busy) return;
    // A focus and visibility event often arrive together. Coalesce them and
    // avoid a second call immediately after a periodic check.
    const remaining = 1000 - (performance.now() - this.lastCheckAt);
    if (remaining > 0) this.schedule(remaining);
    else void this.check();
  };
  act = async () => {
    const action = this.state.action;
    if (this.stopped && !this.disposed) {
      this.stopped = false;
      this.polling.reset();
      this.set({visual: "waiting", title: this.restoring ? "Restoring request" : "Checking request",
        message: this.restoring ? "Checking the saved request and any results." : "Looking for the latest update.", notice: "",
        action: {...action, hidden: true}});
      await this.check();
      return;
    }
    if (this.permissionCard || !this.terminal || this.disposed || this.sent || action.disabled) return;
    this.set({action: {...action, disabled: true, label: "Continuing…"}, notice: ""});
    try {
      await this.contextUpdate;
      // Only an explicit click requests a chat handoff. The host controls when a turn starts.
      const text = this.outcome === "approved" ? `My ${brandName()} permission request ` + this.requestId + " is approved. Please execute the template using the original inputs."
        : this.outcome === "revoked" ? `My ${brandName()} grant has been revoked.`
        : this.repeat ? actionHandoff(this.repeat, this.requestId, this.executionId, this.outcome)
        : `Please summarize my ${brandName()} ` + (this.executionId ? "execution " : "request ") + (this.executionId || this.requestId) + ".";
      const reply = await this.app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      if (reply.isError) throw Error("This host could not continue the conversation. Return to chat to continue; your result is still shown here.");
      this.sent = true;
      // Not a failure: the host sent it, or asks first.
      this.set({notice: "Your client may ask you to review and send the message in chat.", noticeTone: "info"});
    } catch (error) { this.set({notice: (error as Error).message}); }
    finally { this.set({action: {...this.state.action, disabled: this.sent, label: this.sent ? "Added to chat" : "Continue in chat"}}); }
  };
  stop = () => {
    this.version.stop();
    this.details.stop();
    this.disposed = true;
    clearTimeout(this.timer);
    const patch: Partial<CardState> = {action: {...this.state.action, hidden: true}};
    if (!this.terminal) Object.assign(patch, {visual: "stopped", title: "Updates stopped",
      message: "This card is no longer checking. Return to chat to check the existing request."});
    this.set(patch);
    this.updateActivity();
  };
  applyTheme(context: McpUiHostContext | undefined) {
    // Hosts send partial context updates; do not reset omitted theme settings.
    // With no host theme, CSS follows the device's light/dark preference.
    if (context?.theme) applyDocumentTheme(context.theme);
    if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
    if (context?.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
  }
  checkVersion() {
    if (this.ready && !this.disposed && !document.hidden && this.hostCapabilities()?.serverResources) {
      void this.version.check();
    }
  }
  start() {
    const app = this.app;
    app.ontoolinput = ({ arguments: args }) => {
      if (!this.disposed && args) {
        this.toolInput = args;
        if (typeof args.request_id === "string") this.requestId = args.request_id;
        if (typeof args.execution_id === "string") this.executionId = args.execution_id;
        this.inputCursor = typeof args.cursor === "string" ? args.cursor : undefined;
        // read_email's own input. A result it returned at once carries no
        // continuation, but its deferred bodies still follow by repeating the
        // detail call, since the status tools are not served beside it.
        if (typeof args.query_search === "string") this.details.repeat = true;
      }
    };
    app.ontoolresult = result => { try { this.receive(unpack(result as ToolResult)); } catch (error) { this.fail(error as Error); } };
    app.ontoolcancelled = this.stop;
    app.onteardown = async () => { this.stop(); return {}; };
    app.onhostcontextchanged = context => { this.applyTheme(context); this.modelContext.hostChanged(context as Record<string, unknown>); };
    document.addEventListener("visibilitychange", this.refreshOnReturn);
    window.addEventListener("focus", this.refreshOnReturn);
    window.addEventListener("pageshow", this.refreshOnReturn);
    app.connect().then(() => {
      this.ready = true;
      this.checkVersion();
      this.applyTheme(app.getHostContext());
      this.modelContext.hostChanged(app.getHostContext() as Record<string, unknown>, true);
      this.updateActivity(); this.schedule();
    }).catch(() => {
      this.stop();
      this.set({notice: "This client could not open the card. Return to your assistant to continue this request."});
    });
  }
}
