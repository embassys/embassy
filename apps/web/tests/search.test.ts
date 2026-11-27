// An email search in plain words: decoding, the summary in titles and asks,
// chips, the dates' wording and the sent-request page's address.
import "./catalog";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import example from "../../../contracts/examples/request-email.json";
import { approvedOutcome, askText, endedOutcome, namedAsk, outcomeWords, plainName, theirAsk } from "../app/plain";
import { parse, paths, returnPath } from "../app/router";
import type { PermissionRequest, SearchWords } from "../app/types";
import { calendarDay, datesText, firstValue, groupTitle, rowWords, searchChips, searchSummary } from "../app/ui/Search";

// Exact server output for the spec's fixtures.
const ANY: SearchWords = {
  summary: "from billing@acme.com or with “invoice” in the subject",
  join: "or",
  rows: [
    { label: "From", values: [{ text: "billing@acme.com", kind: "address" }], join: "or" },
    { label: "Subject has", values: [{ text: "invoice", kind: "text" }], join: "or" },
  ],
};
// (from:a@x.com OR to:a@x.com) AND cc:me@x.com
const MIXED: SearchWords = {
  summary: "copied to me@x.com",
  join: "and",
  rows: [
    { label: "Copied to", values: [{ text: "me@x.com", kind: "address" }], join: "or" },
    {
      join: "or",
      rows: [
        { label: "From", values: [{ text: "a@x.com", kind: "address" }], join: "or" },
        { label: "Sent to", values: [{ text: "a@x.com", kind: "address" }], join: "or" },
      ],
      label: "Any of",
      summary: "From a@x.com or sent to a@x.com",
    },
  ],
};
// (from:a@x.com AND subject:report) OR cc:me@x.com: one alternative of two fields.
const ALTERNATIVE: SearchWords = {
  summary: "matching a search",
  join: "or",
  rows: [
    {
      join: "and",
      label: "All of",
      summary: "From a@x.com and subject has “report”",
      rows: [
        { label: "From", values: [{ text: "a@x.com", kind: "address" }], join: "or" },
        { label: "Subject has", values: [{ text: "report", kind: "text" }], join: "or" },
      ],
    },
    { label: "Copied to", values: [{ text: "me@x.com", kind: "address" }], join: "or" },
  ],
};
// cc:me@x.com AND (from:ana@northwind.test OR to:ana@northwind.test OR
// (subject:offsite AND NOT from:noreply@x.com)) AND date:[2026-10-10 TO 2027-01-11]
const NESTED: SearchWords = JSON.parse(
  '{"summary": "copied to me@x.com", "join": "and", "rows": [{"label": "Copied to", "values": [{"text": "me@x.com", "kind": "address"}], "join": "or"}, {"join": "or", "rows": [{"label": "From", "values": [{"text": "ana@northwind.test", "kind": "address"}], "join": "or"}, {"label": "Sent to", "values": [{"text": "ana@northwind.test", "kind": "address"}], "join": "or"}, {"join": "and", "rows": [{"label": "Subject has", "values": [{"text": "offsite", "kind": "text"}], "join": "or"}, {"label": "Not from", "values": [{"text": "noreply@x.com", "kind": "address"}], "join": "or"}], "label": "All of", "summary": "Subject has “offsite” and not from noreply@x.com"}], "label": "Any of", "summary": "From ana@northwind.test or sent to ana@northwind.test, or 1 more"}, {"label": "Received", "dates": {"start": "2026-10-10", "end": "2027-01-11"}}]}',
);
const SENT_TO: SearchWords = {
  summary: "sent to hello@embassys.ai",
  join: "and",
  rows: [
    { label: "Sent to", values: [{ text: "hello@embassys.ai", kind: "address" }], join: "or", dates: null, rows: null },
    { label: "Received", dates: { start: "2026-10-10", end: "2027-01-11" }, values: null, join: null, rows: null },
  ],
};

const request = (search: SearchWords | null, extra: Partial<PermissionRequest> = {}): PermissionRequest =>
  ({ ...(example as unknown as PermissionRequest), search, ...extra });

const now = new Date(2026, 9, 12);
const short = (d: Date, year = false) => d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });

test("the contract's example decodes with its search, and without one", () => {
  const r = example as unknown as PermissionRequest;
  assert.equal(r.search?.summary, "from billing@example.test");
  assert.equal(r.search?.join, "and");
  // A field row has no summary; only a group does.
  assert.equal(r.search?.rows[0]?.summary, null);
  assert.deepEqual(r.search?.rows[0]?.values, [{ kind: "address", text: "billing@example.test" }]);
  assert.equal(searchSummary(r.template_ref, r.search), "from billing@example.test");
  assert.equal(searchSummary(r.template_ref, null), null);
  // Only an email search uses its words.
  assert.equal(searchSummary("notes.search@1", r.search), null);
});

test("titles and asks use the summary, and keep the query without one", () => {
  const r = request(SENT_TO);
  assert.equal(askText(r.template_ref, r.params, r.template_name, r.search), "read your emails sent to hello@embassys.ai");
  assert.equal(plainName(r.template_ref, r.template_name, r.search), "Emails sent to hello@embassys.ai");
  assert.equal(theirAsk(r), "read their emails sent to hello@embassys.ai");
  assert.equal(namedAsk(r, "Ann"), "read Ann’s emails sent to hello@embassys.ai");

  const old = request(null);
  assert.equal(askText(old.template_ref, old.params, old.template_name, old.search), "read your emails matching “from:billing@example.test”");
  assert.equal(plainName(old.template_ref, old.template_name, old.search), "Emails matching a search");
});

test("other asks name the owner in the requester's form", () => {
  const busy = request(null, { template_ref: "calendar.read@1", params: { show_titles: false } });
  assert.equal(theirAsk(busy), "see when they’re busy");
  assert.equal(namedAsk(busy, "Ben"), "see when Ben is busy");
  const calendar = request(null, { template_ref: "calendar.read@1", params: {} });
  assert.equal(namedAsk(calendar, "Ben"), "see Ben’s calendar");
  const location = request(null, { template_ref: "location.read@1", params: {} });
  assert.equal(askText(location.template_ref, location.params, location.template_name), "see where you are");
  assert.equal(theirAsk(location), "see where they are");
  assert.equal(namedAsk(location, "Ben"), "see where Ben is");
});

test("chips come from top-level rows only, and never from alternatives", () => {
  assert.deepEqual(searchChips(SENT_TO, now), [
    { type: "people", icon: "to", key: "to", values: ["hello@embassys.ai"] },
    { type: "plain", icon: "calendar", text: `${short(new Date(2026, 9, 10), true)} – ${short(new Date(2027, 0, 11), true)}` },
  ]);
  // Alternatives are not limits that all apply.
  assert.deepEqual(searchChips(ANY, now), []);
  assert.deepEqual(searchChips(ALTERNATIVE, now), []);
  // A group has no chip; its rows are on the card.
  assert.deepEqual(searchChips(MIXED, now), [{ type: "people", icon: "cc", key: "cc", values: ["me@x.com"] }]);
  assert.deepEqual(
    searchChips(NESTED, now).map((c) => (c.type === "plain" ? c.icon : c.key)),
    ["cc", "calendar"],
  );
  const many: SearchWords = {
    summary: "",
    join: "and",
    rows: [
      { label: "From", values: [{ text: "a@x.com", kind: "address" }, { text: "b@y.com", kind: "address" }], join: "or" },
      { label: "Copied to", values: [{ text: "c@z.com", kind: "address" }], join: "or" },
      { label: "Subject has", values: [{ text: "invoice", kind: "text" }], join: "or" },
      { label: "Mentions", values: [{ text: "offsite", kind: "text" }], join: "or" },
      { label: "Not from", values: [{ text: "spam@x.com", kind: "address" }], join: "or" },
    ],
  };
  assert.deepEqual(
    searchChips(many, now).map((c) => (c.type === "plain" ? c.text : `${c.type}:${c.icon}:${c.values.join(",")}`)),
    ["people:person:a@x.com,b@y.com", "people:cc:c@z.com", "keyword:subject:invoice", "keyword:search:offsite"],
  );
});

test("calendar days are local days, never UTC instants", () => {
  // The runner sets TZ west of Greenwich, where a UTC parse names 9 Oct.
  assert.ok(new Date().getTimezoneOffset() > 0, "tests run west of Greenwich");
  const d = calendarDay("2026-10-10")!;
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()], [2026, 9, 10, 0]);
  assert.equal(calendarDay("2026-10-10T00:00:00Z"), null);
  assert.equal(calendarDay(null), null);
});

test("dates read as a range, one day or an open end, with the year only when needed", () => {
  const oct10 = new Date(2026, 9, 10);
  const nov2 = new Date(2026, 10, 2);
  assert.equal(datesText({ start: "2026-10-10", end: "2026-11-02" }, now), `${short(oct10)} – ${short(nov2)}`);
  assert.equal(datesText({ start: "2026-10-10", end: "2027-01-11" }, now), `${short(oct10, true)} – ${short(new Date(2027, 0, 11), true)}`);
  assert.equal(datesText({ start: "2026-10-10", end: "2026-10-10" }, now), short(oct10));
  assert.equal(datesText({ start: "2026-10-10", end: null }, now), "Since " + short(oct10));
  assert.equal(datesText({ start: null, end: "2026-11-02" }, now), "Until " + short(nov2));
  assert.equal(datesText({ start: null, end: "2027-01-11" }, now), "Until " + short(new Date(2027, 0, 11), true));
});

test("each chip reads as one sentence, a group as its pill", () => {
  assert.equal(rowWords(SENT_TO.rows[0]!, now), "Sent to hello@embassys.ai");
  assert.equal(rowWords(ANY.rows[1]!, now), "Subject has “invoice”");
  assert.equal(groupTitle(MIXED.rows[1]!), "Any of 2");
  assert.equal(rowWords(MIXED.rows[1]!, now), "Any of 2: From a@x.com or sent to a@x.com");
  assert.equal(rowWords(ALTERNATIVE.rows[0]!, now), "All of 2: From a@x.com and subject has “report”");
  assert.equal(rowWords(NESTED.rows[1]!, now), "Any of 3: From ana@northwind.test or sent to ana@northwind.test, or 1 more");
  assert.equal(groupTitle(NESTED.rows[1]!.rows![2]!), "All of 2");
  const two = { label: "From", values: [{ text: "billing@acme.com", kind: "address" as const }, { text: "ops@acme.com", kind: "address" as const }], join: "or" as const };
  assert.equal(rowWords(two, now), "From billing@acme.com or ops@acme.com");
});

test("example emails take their sender and topic from the rows", () => {
  assert.equal(firstValue(ANY.rows, ["From"]), "billing@acme.com");
  assert.equal(firstValue(ANY.rows, ["Subject has"]), "invoice");
  // Nested in a group, as in the mixed search; a negated field never matches.
  assert.equal(firstValue(MIXED.rows, ["From"]), "a@x.com");
  assert.equal(firstValue(NESTED.rows, ["Subject has"]), "offsite");
  assert.equal(firstValue([{ label: "Not from", values: [{ text: "x@y.z", kind: "address" }], join: "or" }], ["From"]), undefined);
});

test("a sent request has its own page under Shared with you", () => {
  assert.equal(paths.sent("abc"), "/app/shared/requests/abc");
  assert.deepEqual(parse("/app/shared/requests/abc"), { page: "sent", dir: "in", id: "abc" });
  // Requests to you stay on Home; there is no sent page under You share.
  assert.deepEqual(parse("/app/requests/abc"), { page: "request", id: "abc" });
  assert.deepEqual(parse("/app/you-share/requests/abc"), { page: "list", dir: "out" });
  assert.equal(returnPath("/app/shared/requests/abc"), "/app/people");
});

test("an approved sent request names the permission it became", () => {
  const body = { status: 410, reason: "request_approved", server: { grant_id: "g1", status: "active", role: "requester" } };
  assert.deepEqual(approvedOutcome(body), { kind: "approved", grantId: "g1", live: true });
  assert.deepEqual(approvedOutcome({ ...body, server: { ...body.server, status: "revoked" } }), { kind: "approved", grantId: "g1", live: false });
  // Any other error, or a 410 without the permission, is only "no longer waiting".
  assert.deepEqual(approvedOutcome({ status: 404, reason: "not_found" }), { kind: "gone" });
  assert.deepEqual(approvedOutcome({ status: 410, reason: "request_approved" }), { kind: "gone" });
  assert.deepEqual(outcomeWords({ kind: "approved", grantId: "g1", live: true }, "Ann"), {
    title: "Approved",
    line: "Ann approved this. Your agent can now use it.",
  });
  assert.equal(outcomeWords({ kind: "approved", grantId: "g1", live: true }).line, "This request was approved. Your agent can now use it.");
});

test("a sent request read on its own says how it ended", () => {
  const r = { ...example, requester: { ...example.requester, id: "me" } } as unknown as PermissionRequest;
  const later = Date.parse(r.expires_at) - 1000;
  assert.equal(endedOutcome({ ...r, status: "pending" }, "me", later), null);
  assert.deepEqual(endedOutcome({ ...r, status: "pending" }, "me", Date.parse(r.expires_at) + 1000), { kind: "expired" });
  assert.deepEqual(endedOutcome({ ...r, status: "denied" }, "me", later), { kind: "denied" });
  assert.deepEqual(endedOutcome({ ...r, status: "withdrawn" }, "me", later), { kind: "withdrawn" });
  assert.deepEqual(endedOutcome({ ...r, status: "pending" }, "someone else", later), { kind: "gone" });
  assert.equal(outcomeWords({ kind: "denied" }, "Ann").line, "Ann declined this.");
  assert.equal(outcomeWords({ kind: "expired" }, "Ann").line, "Ann didn’t answer in time.");
  assert.equal(outcomeWords({ kind: "gone" }).line, "This request is no longer waiting.");
});
