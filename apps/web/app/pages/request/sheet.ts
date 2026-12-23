// What the request sheet knows and decides, apart from how it is drawn: the
// template, the owner's accounts and choices, the preview of their own
// results, and Approve and Decline. Every part of the sheet reads it.
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../../api";
import { isConnected, isRevoked, useInbox } from "../../App";
import { DAY, day, firstName, knownZone, paramFacts, paramWindow, possessive, when, windowText } from "../../format";
import { busyOnly, decidedWords, docWriteWords, isActionTool, isChange, isDocWrite, rangeOf, rangeWords, recipientsOf, WRITE_UNKNOWN } from "../../plain";
import { navigate, paths } from "../../router";
import type { RequestAsker } from "@embassys/contracts";
import { useLoad, useReady, useSession } from "../../session";
import { canApproveWith, isBuiltIn, isDeviceCalendar, isLocationDevice, serves, type Expiry, type Grant, type PermissionRequest, type RequestPreview, type Template } from "../../types";
import { useSubmit, useToast } from "../../ui/bits";
import { useBeside } from "../../ui/split";
import { searchQuery } from "../../ui/Search";
import { docQuery } from "../../ui/Docs";
import { capabilityOf, connectorOf, type CatalogOption } from "../../catalog";
import { actionValues, examples, firstWriteParams, fromRecords, kindOf, limited, resourceParts, roleOf, type Kind, type Result, type Role } from "../preview";
import { useOpen } from "../PermLayout";
import { deviceApproval } from "../../keys";
import { isLocked, useKeys } from "../secret-key";
import { missingAccount } from "./account-choice";
import { missingDevice } from "./location";

/** A date input's value for this moment, in the reader's own calendar. */
export const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Who asks as the server checked it (D139), for the header beside the name
 * they chose; null until it loads, or when the server has nothing checked.
 */
export function useAsker(id: string): { address: string; server: string | null } | null {
  const asker = useLoad(() => api<RequestAsker>("/app/api/requests/" + encodeURIComponent(id) + "/asker", "GET", undefined, { expected: [404] }), [id]);
  const found = asker.data;
  return found?.address ? { address: found.address, server: found.server } : null;
}

export function useSheet(r: PermissionRequest) {
  const { setup, me } = useReady();
  const { changed } = useSession();
  const inbox = useInbox();
  const toast = useToast();
  // Beside Home on a wide screen, the next request opens once you decide (D254).
  const beside = useBeside();
  const submit = useSubmit();
  const [template, setTemplate] = useState<Template | null>(null);
  // With advanced protection, another person's approval is signed with a passkey (D202).
  const keys = useKeys();
  useEffect(() => {
    api<Template>("/v1/templates/" + encodeURIComponent(r.template_ref)).then(setTemplate, (e: Error) => submit.setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r.template_ref]);

  const guarded = !!template && Object.keys(template.guardrails || {}).length > 0;
  const guardKey = guarded ? (Object.keys(template!.guardrails!)[0] ?? "") : "";
  const required = guarded && Object.values(template!.guardrails!).includes("required");
  const mutation = template?.effect === "mutation";
  const operation = template?.operation ?? "";
  // The owner's accounts of this connector, leaving out disconnected ones.
  const ofConnector = inbox.connections.filter((c) => c.connector_slug === r.connector_slug && !isRevoked(c));
  // Only accounts the service will bind an approval to: of the connector, or
  // a device calendar standing in for Google's on the reads and adds it
  // serves, live, on an approvable backend (`APPROVABLE_BACKENDS`) and not paused.
  // Like a location device, a device calendar is connected in the Apple app, never here.
  const accounts = inbox.connections.filter(
    (c) => serves(c, r.connector_slug, r.template_ref) && !isRevoked(c) && isConnected(c) && canApproveWith(c) && !c.integration_disabled,
  );
  // The owner's own profile is built in: nothing to connect, and the service
  // creates it when the request is made, so it is missing only if switched off.
  const builtIn = isBuiltIn(r.connector_slug);
  // Where you are comes from one device the owner connected in the Embassys
  // app. Once one is, any client approves; the web cannot connect one.
  const device = isLocationDevice(r.connector_slug);
  // A guest has no device connected, so the web can only decline it.
  const inApp = !!me.guest && device;
  // Why nothing can be approved yet, and what fixes it (all clients alike).
  const missing = builtIn ? null : device ? missingDevice(ofConnector) : missingAccount(r.connector_slug, ofConnector, setup);
  const unavailable = !builtIn ? missing?.reason ?? "" : "Your contact details aren’t available to share right now.";
  // A request for longer starts as the permission it would replace has them:
  // its parts, its accounts and its review choice (2026-10-14).
  const was = r.extends ?? null;
  const [account, setAccount] = useState(() => was?.connection_ids?.find((id) => accounts.some((c) => c.id === id)) ?? "");
  // With several accounts of the type, a tick each, all ticked to start (D83).
  const [ticked, setTicked] = useState<string[] | null>(() => (was?.connection_ids?.length ? was.connection_ids : null));
  const [fields, setFields] = useState<string[] | null>(() => (was?.returned_fields?.length ? was.returned_fields : null));
  const longest = Math.max(1, r.requested_validity_days);
  const [picked, setPicked] = useState<"" | "true" | "false">("");
  const [calendars, setCalendars] = useState("primary");
  // Invitations go to every guest to start with (D258); the owner can choose not to send them.
  const [invites, setInvites] = useState("all");
  // Embassy's difference (D237): attachment downloads start on; the owner turns them off.
  const [downloads, setDownloads] = useState(true);
  const [note, setNote] = useState("");
  // When access ends (D167): what the requester asked, a shorter length, just
  // once, or another date, never later than the ask. A contract shared for a
  // short time only (where someone is) never ends past its longest either.
  const askedEnd = r.requested_expires_at ? new Date(r.requested_expires_at) : null;
  const most = template?.max_validity_days;
  const latest = ((now: number) => {
    const asked = askedEnd && askedEnd.getTime() > now ? askedEnd.getTime() : now + longest * DAY;
    return new Date(most ? Math.min(asked, now + most * DAY) : asked);
  })(Date.now());
  const [end, setEnd] = useState<EndChoice>("asked");
  const [endDay, setEndDay] = useState("");
  const endChoices = endChoicesFor(latest, !!r.owner_chooses_expiry);
  // The end the current choice names: null for just once, or when no date is picked yet.
  const endAt = (now = Date.now()): Date | null => {
    if (end === "once") return null;
    if (end === "week") return new Date(now + 7 * DAY);
    if (end === "tomorrow") return new Date(now + DAY);
    if (end === "date") {
      if (!endDay) return null;
      const last = new Date(endDay + "T23:59");
      return last > latest ? latest : last;
    }
    return latest;
  };
  const [preview, setPreview] = useState<{ key: string; data: RequestPreview | null } | null>(null);

  const person = r.requester.display_name;
  // An action is confirmed each time unless the owner opts out; read results
  // are shared without a check unless the owner opts in or the template requires one.
  const guard =
    picked ||
    (mutation || required
      ? "true"
      : // A request for longer keeps the permission's choice, where the owner has one.
        was?.review != null && !isActionTool(r.template_ref)
        ? was.review
          ? "true"
          : "false"
        : "false");
  // One device answers a location permission, so its devices are a choice, not ticks.
  const several = accounts.length > 1 && !device;
  // In the accounts' own order; an account that went away drops out.
  const chosenIds = several ? accounts.map((c) => c.id).filter((id) => !ticked || ticked.includes(id)) : [];
  // The preview and the example read the first chosen account.
  const chosenAccount = several ? chosenIds[0] ?? "" : account || accounts[0]?.id || "";
  const accountLabel = accounts.find((c) => c.id === chosenAccount)?.external_account_label ?? "";
  const approveIds = several ? chosenIds : chosenAccount ? [chosenAccount] : [];
  // The chosen device calendars answer from the calendars chosen on their own
  // device, so Google's calendar IDs and invitations are not theirs.
  const chosenDevices = accounts.filter((c) => isDeviceCalendar(c.connector_slug) && approveIds.includes(c.id));
  // A calendar read covers every calendar of each other chosen account (D242).
  const everyCalendar = r.template_ref === "calendar.read@1" ? accounts.filter((c) => !isDeviceCalendar(c.connector_slug) && approveIds.includes(c.id)) : [];
  // A calendar read without titles shares busy blocks: when each event is and whether it is confirmed.
  const busy = busyOnly(r.template_ref, r.params, r.scope);
  const all = (template?.returned_fields ?? []).filter((f) => !busy || ["time", "status"].includes(f));
  const chosen = fields ?? all;
  const kind: Kind = kindOf(r.connector_slug, template?.name ?? r.template_name, all, busy, r.template_ref);
  // One of the per-action tools: a search, a recipient or a time range, and an end the owner picks.
  const tool = isActionTool(r.template_ref);
  const ownerExpires = !!r.owner_chooses_expiry;
  // A send or an add whose approval covers later ones too, each confirmed by the owner.
  const scopedAction = mutation && tool;
  const range = rangeOf(r.scope);
  const to = recipientsOf(r.scope, r.params);
  const search = searchQuery(r.template_ref, r.params);
  // A document search's words, drawn on their own Which documents card.
  const docSearch = docQuery(r.template_ref, r.params);
  // One exact change to a document, approved on its own: nothing to confirm again once approved.
  const docWrite = mutation && isDocWrite(r.template_ref);
  // A change to or deletion of an event the owner has (D261): the preview reads it as it is now.
  const changes = mutation && isChange(r.template_ref);
  const located = kind === "location";
  // The owner's choices on approval, from the capability (catalog `options`):
  // Google Calendar's calendar IDs and invitations, email attachment downloads.
  const option = (name: string) => capabilityOf(r.template_ref)?.options?.find((o) => o.name === name);
  const calendarsOption = option("calendars");
  const invitesOption = option("send_updates");
  const attachOption = option("attachment_downloads");
  // The contract asks for a binding when its own connector takes the option.
  const takes = (o: CatalogOption | undefined) => !!o && (!o.connectors || o.connectors.includes(r.connector_slug));
  // A chosen account of a connector the option is for (Google Calendar, not a
  // device calendar) is among the chosen, so the owner is asked for it.
  const chooses = (o: CatalogOption | undefined) =>
    takes(o) && accounts.some((c) => approveIds.includes(c.id) && (!o!.connectors || o!.connectors.includes(c.connector_slug)));
  const googleCalendar = chooses(calendarsOption);
  const asksInvites = chooses(invitesOption);
  const canAttach = !!attachOption?.requires_field && chosen.includes(attachOption.requires_field);

  // The owner's own results for this request, read with its exact filters
  // from the chosen account and calendars. Only the latest choice is shown.
  const calendarList = calendars.split(/\n/).map((s) => s.trim()).filter(Boolean);
  // Never for a location or a device calendar: reading it asks the owner's device, and the read is the request.
  const asksDevice = isDeviceCalendar(accounts.find((c) => c.id === chosenAccount)?.connector_slug);
  // A change looks for its event in each chosen account in turn (D261): each
  // call names its account, which the request does not keep, and an event's ID
  // is one account's.
  const previewIds = changes
    ? approveIds.filter((id) => !isDeviceCalendar(accounts.find((c) => c.id === id)?.connector_slug))
    : chosenAccount && !asksDevice
      ? [chosenAccount]
      : [];
  const previewKey = template && (!mutation || changes) && !located && previewIds.length ? [...previewIds, ...(googleCalendar && guarded ? calendarList : [])].join("\n") : "";
  useEffect(() => {
    if (!previewKey) return;
    let current = true;
    const timer = setTimeout(async () => {
      const body = googleCalendar && guarded ? { bindings: { calendars: calendarList } } : undefined;
      let data: RequestPreview | null = null;
      for (const id of previewIds) {
        const got = await api<RequestPreview>(`/v1/requests/${r.id}/preview?connection_id=${encodeURIComponent(id)}`, "POST", body, { quiet: true }).catch(() => null);
        data = got ?? data;
        if (!current || got?.outcome === "results") break;
      }
      if (current) setPreview({ key: previewKey, data });
    }, 350);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey, r.id]);
  const loaded = preview && preview.key === previewKey ? preview.data : undefined;

  const blocker = !template || inApp
    ? ""
    : !accounts.length
      ? unavailable
      : !approveIds.length
        ? "Tick at least one account to share from."
        : !mutation && !chosen.some((f) => f !== "id")
          ? "Keep at least one piece of information to approve."
          : asksInvites && !invites
            ? "Choose whether invitations are sent."
            : "";

  const approve = (e: FormEvent) => {
    e.preventDefault();
    void submit.run(async () => {
      if (!template) throw Error("This request is still loading.");
      if (blocker) throw Error(blocker);
      const at = endAt();
      if (end === "date" && !at) throw Error("Pick the date access ends.");
      // The requester's own end, exactly, when the owner kept it.
      const until = end === "asked" && askedEnd && at?.getTime() === askedEnd.getTime() ? r.requested_expires_at! : at?.toISOString();
      const expiry: Expiry | null = !ownerExpires ? null : end === "once" ? { mode: "once" } : { mode: "until", until: until! };
      // A server that sets the end itself takes whole days.
      const days = Math.min(longest, Math.max(1, Math.ceil(((at?.getTime() ?? Date.now()) - Date.now()) / DAY)));
      // The passkey opens the accounts for them and signs what this approval gives.
      const device = withPasskey ? await deviceApproval(me.id, r.id, approveIds) : null;
      const grant = await api<Grant>("/v1/requests/" + r.id + "/approve", "POST", {
        execute_now: false,
        // Every account the permission covers: one, or those ticked (D83).
        connection_ids: approveIds,
        ...(expiry ? { expiry } : { validity_days: days }),
        returned_fields: mutation ? template.returned_fields : chosen,
        ...(canAttach ? { attachment_downloads: downloads } : {}),
        ...(guarded
          ? {
              // One exact change, read on this page (a document's, or an event's D261): nothing to confirm again.
              guardrails: { [guardKey]: !docWrite && !changes && (scopedAction || guard === "true") },
              bindings: {
                // An account the option is not for (a device calendar) takes its
                // `otherwise`, but the contract still asks for the binding.
                ...(takes(calendarsOption) ? { calendars: googleCalendar ? calendarList : calendarsOption!.otherwise } : {}),
                ...(takes(invitesOption) ? { send_updates: asksInvites ? invites : invitesOption!.otherwise } : {}),
              },
            }
          : {}),
        note: note || null,
        ...(device ? { device_approval: device } : {}),
      });
      // A protected account may still be waiting for the assistant to dispatch the write.
      const ran = grant.execution?.status;
      const lastsWords = grant.once ? "once" : grant.valid_until ? "until " + when(grant.valid_until) : "with no end date";
      toast(
        ran === "running"
          ? decidedWords(ran, "Approved.")
          : scopedAction && ran
          ? ran === "unknown"
            ? "Approved. " + WRITE_UNKNOWN
            : ran === "succeeded"
            ? kind === "email"
              ? "Approved and sent. Later emails come here for you to confirm."
              : "Approved and added. Later events come here for you to confirm."
            : `Approved, but the ${kind === "email" ? "email could not be sent" : "event could not be added"}. ${firstName(person)}’s agent can try again.`
          : docWrite
            ? `Approved. ${possessive(firstName(person))} agent can now ${docWriteWords(r.template_ref)}.`
            : changes
            ? `Approved. ${possessive(firstName(person))} agent can now ${r.params.delete === true ? "delete this event" : "change this event"}.`
            : mutation
            ? "Approved. The agent can now send the action."
            : guard === "true"
              ? "Approved. Results come here for your check before they are shared."
              : "Approved. " + firstName(person) + "’s agent can use it " + lastsWords + ".",
        "happy",
      );
      inbox.settle(r.id);
      changed();
      // The new permission, in place of the request: it has the request's id.
      // Your own assistant's is one you use, with its Assistants tab. Beside
      // Home, the next request instead; the permission is under People.
      if (beside) navigate(paths.home());
      else navigate(paths.permission(r.requester.id === r.owner.id ? "in" : "out", grant.id ?? r.id), { replace: true });
    });
  };
  const decline = () =>
    void submit.run(async () => {
      await api("/v1/requests/" + r.id + "/deny", "POST", { note: note || null });
      toast("Refused. Nothing was shared.", "down");
      inbox.settle(r.id);
      changed();
      navigate(paths.home());
    });

  // The request's own filters sit under the parts they limit; the rest are chips.
  const window_ = paramWindow(r.params, r.requested_data_window);
  const byRole: Partial<Record<Role, string>> = {};
  const otherFilters: { label: string; text: string; datetime?: string }[] = [];
  const asked = new Set(all.map((f) => roleOf(kind, f)).filter(Boolean) as Role[]);
  // A per-action request's own inputs are drawn as its search, range or first message instead.
  for (const f of (tool && !mutation) || docSearch || docWrite ? [] : paramFacts(r.params)) {
    const k = f.label.toLowerCase().replaceAll(" ", "_");
    let target: [Role, string] | undefined;
    if (kind === "email" && ["senders", "sender", "from"].includes(k)) target = ["sender", "Only from " + f.text];
    else if (kind === "email" && ["to", "recipients", "addressees"].includes(k)) target = ["to", "Only to " + f.text];
    else if ((kind === "email" || kind === "document") && ["subjects", "subject", "query", "keywords", "search"].includes(k))
      target = kind === "email" ? ["subject", `Matching “${f.text}”`] : ["title", `Titles matching “${f.text}”`];
    if (target && asked.has(target[0]) && !mutation) byRole[target[0]] = target[1];
    else otherFilters.push(f);
  }
  // The date window is the read's own limit, said once beside its thumbnail.
  const windowLabel = window_ && !mutation && !tool ? windowText(window_) : "";
  // A calendar permission's range, open at either end, said once beside its thumbnail.
  // An event to add is said in its own zone, as its preview draws it.
  const rangeLabel = range ? rangeWords(range, mutation ? knownZone(r.params.timezone) : undefined) : "";

  const real = loaded?.outcome === "results" && !mutation ? fromRecords(kind, loaded.sample) : [];
  // The event a change would touch, from the chosen account as it is now (D261),
  // whatever layout the catalog gives the change itself.
  const targets = changes && loaded?.outcome === "results" ? fromRecords("event", loaded.sample) : [];
  // Nothing matched: say so rather than inventing results.
  const nothing = loaded?.outcome === "none";
  const waiting = !!previewKey && loaded === undefined;
  const example = real.length ? real : examples(kind, r.params, accountLabel || "you@example.test", r.search);
  // What the first write would send or add: the request's own inputs, else
  // the write it holds (a send's or an add's scope names only what it may do).
  const firstParams = mutation ? { ...firstWriteParams(r.first_write), ...r.params } : r.params;
  const action = mutation ? actionValues(kind, firstParams) : {};
  const parts = resourceParts(kind, all, mutation);
  const extras = mutation ? [] : all.filter((f) => f !== "id" && !roleOf(kind, f));
  const rows = parts.map((p) => {
    const askedPart = mutation ? !!p.roles.map((x) => action[x]).find(Boolean) : p.fields.length > 0;
    // A link to the record at its service reads as what it does, not as an address.
    const openLabel = connectorOf(r.connector_slug)?.open_label;
    const opensIn = !mutation && !!openLabel && p.roles.includes("link");
    const value = mutation
      ? p.roles.map((x) => action[x]).find(Boolean) ?? "—"
      : opensIn
        ? openLabel!.replace(/^Open\b/, "Opens it")
        : p.roles.map((x) => example[0]?.parts[x]).find(Boolean) ?? "—";
    return { p, asked: askedPart, value, on: !mutation && askedPart && p.fields.every((f) => chosen.includes(f)) };
  });
  const notAsked = rows.filter((x) => !x.asked).map((x) => x.p.label.toLowerCase());
  // An event to add is drawn as it would sit in the calendar.
  const eventAction = mutation && operation === "calendar.create_event";
  const toggleAll = (fs: string[], on: boolean) => setFields(on ? [...new Set([...chosen, ...fs])] : chosen.filter((x) => !fs.includes(x)));
  const shown = (example.length ? example : [{ parts: {} } as Result]).map((x) => limited(x, kind, all, chosen));

  // Your own agent asking (D177) is named by its own name, in place of a person's.
  const own = r.requester.id === me.id;
  const withPasskey = !own && isLocked(keys.data);
  const first = own ? r.agent_name || "your agent" : firstName(person);
  const their = own ? first : `${possessive(first)} agent`;
  // When access ends, as its row says it: the current choice.
  const pickedEnd = endAt();
  // Your own agent's read asked first covers that read alone (D267).
  const lastsText = r.each_time ? "This read only" : end === "once" ? "Just once" : pickedEnd ? day(pickedEnd) : "Pick a date";
  // Results: the review choice, when there is one to make.
  // Nothing to check after a read you approved before it runs (D267).
  const reviewed = guarded && !docWrite && !changes && !r.each_time;
  const choosable = reviewed && !(required || scopedAction);
  const hasPreview = !mutation && !located;
  const open = useOpen();
  const accountOptions = accounts.map((c) => ({ id: c.id, label: c.external_account_label, slug: c.connector_slug, name: c.connector_display_name }));
  // The decision's quiet line: what is still needed, while it is, otherwise the deadline.
  // A missing account is said once, by the accounts above.
  const needs = inApp
    ? "Answer this in the Embassys app. Where you are comes from a device you connect there, so it can’t be approved on the web."
    : accounts.length
      ? blocker
      : "";


  return { withPasskey, r, setup, me, changed, inbox, toast, submit, template, setTemplate, guarded, guardKey, required, mutation, operation, ofConnector, accounts, builtIn, device, inApp, missing, unavailable, was, account, setAccount, ticked, setTicked, fields, setFields, longest, latest, end, setEnd, endDay, setEndDay, endChoices, endAt, picked, setPicked, calendars, setCalendars, invites, setInvites, downloads, setDownloads, note, setNote, askedEnd, preview, setPreview, person, guard, several, chosenIds, chosenAccount, accountLabel, approveIds, chosenDevices, everyCalendar, busy, all, chosen, kind, tool, ownerExpires, scopedAction, range, to, search, docSearch, docWrite, located, option, calendarsOption, invitesOption, attachOption, takes, chooses, googleCalendar, asksInvites, canAttach, calendarList, asksDevice, previewKey, loaded, blocker, approve, decline, window_, byRole, otherFilters, asked, windowLabel, rangeLabel, real, nothing, waiting, changes, targets,  example, action, parts, extras, rows, notAsked, eventAction, firstParams, toggleAll, shown,  first, own, their, pickedEnd, lastsText, reviewed, choosable,  hasPreview, open, accountOptions, needs };
}

export type Sheet = ReturnType<typeof useSheet>;

/** The ways a request's access can end (D167). */
export type EndChoice = "asked" | "week" | "tomorrow" | "once" | "date";

/**
 * The ends to pick from, latest first: what was asked, a week and tomorrow
 * when they come sooner, just once where the owner sets the end, and another
 * date up to the ask.
 */
export function endChoicesFor(latest: Date, ownerSets: boolean, now = Date.now()): EndChoice[] {
  const sooner = (days: number) => latest.getTime() - now > days * DAY + 60 * 60_000;
  return [
    "asked" as const,
    ...(ownerSets && sooner(7) ? (["week"] as const) : []),
    ...(ownerSets && sooner(1) ? (["tomorrow"] as const) : []),
    ...(ownerSets ? (["once"] as const) : []),
    ...(ownerSets && sooner(1) ? (["date"] as const) : []),
  ];
}

