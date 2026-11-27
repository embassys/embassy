// Google Docs in plain words: the connector's kind, each template's name and
// ask from both sides, uses in Activity, one-line summaries, the change a
// write would make, and "Open in Google Docs" on the owner's document cards.
import "./catalog";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { capability, kindIcon, kindOf } from "../app/format";
import { askText, denialText, docAction, docChangeLine, docLink, docWriteWords, isAction, isDocWrite, namedAsk, ownerChoosesEnd, plainName, reviewText, seesLine, theirAsk, usedPhrase, failedUpstream } from "../app/plain";
import { actionValues, firstWriteParams, kindOf as previewKind, resourceParts } from "../app/pages/preview";
import type { PermissionRequest } from "../app/types";
import { docChangeRows, docQuery } from "../app/ui/Docs";
import { limitLine, limitWords } from "../app/ui/Scope";
import { docsHref, OpenInDocs } from "../app/ui/OpenInDocs";
import { RecordCard, ReviewContent } from "../app/pages/Records";
import { createElement } from "react";
// The browser build: the Node one needs require("stream"), which an ESM bundle cannot.
import { renderToStaticMarkup } from "react-dom/server.browser";

const request = (template_ref: string, params: Record<string, unknown>) =>
  ({ template_ref, params, template_name: "Google Docs", search: null }) as unknown as PermissionRequest;

test("google_docs is a documents account", () => {
  assert.equal(kindOf("google_docs"), "document");
  assert.equal(capability("google_docs"), "Documents");
  assert.equal(kindIcon("google_docs"), "file");
  assert.equal(previewKind("google_docs", "Find documents matching a search", ["id", "title", "url", "modified_at", "body_text"]), "document");
});

test("a document search shares titles, links, edit dates and text", () => {
  const parts = resourceParts("document", ["id", "title", "url", "modified_at", "body_text"]).filter((p) => p.fields.length);
  assert.deepEqual(
    parts.map((p) => p.label),
    ["Title", "Edited", "Content", "Link"],
  );
});

test("each template has a plain name and asks in plain words", () => {
  assert.equal(plainName("docs.search@1", "x"), "Find documents");
  assert.equal(plainName("docs.create@1", "x"), "Create a document");
  assert.equal(plainName("docs.append@1", "x"), "Add text to a document");
  assert.equal(plainName("docs.replace@1", "x"), "Replace text in a document");
  assert.equal(plainName("docs.comment@1", "x"), "Comment on a document");

  assert.equal(askText("docs.search@1", { query: "offsite" }, "x"), "find your documents matching “offsite”");
  assert.equal(askText("docs.create@1", { title: "Agenda", content: "# Agenda" }, "x"), "create a document “Agenda”");
  assert.equal(askText("docs.append@1", { document_id: "abc", text: "Notes" }, "x"), "add text to one of your documents");
  assert.equal(askText("docs.replace@1", { document_id: "abc", find: "Q3", replace_with: "Q4", match_case: true }, "x"), "replace “Q3” with “Q4” in a document");
  assert.equal(askText("docs.comment@1", { document_id: "abc", text: "Looks good" }, "x"), "comment on one of your documents");
});

test("the requester reads the same asks from their side", () => {
  const search = request("docs.search@1", { query: "offsite" });
  assert.equal(theirAsk(search), "find their documents matching “offsite”");
  assert.equal(namedAsk(search, "Ann"), "find Ann’s documents matching “offsite”");
  assert.equal(namedAsk(request("docs.create@1", { title: "Agenda", content: "" }), "Ann"), "create a document “Agenda”");
  assert.equal(namedAsk(request("docs.comment@1", { document_id: "abc", text: "Hi" }), "Ann"), "comment on one of Ann’s documents");
});

test("writes are actions whose end the owner chooses; the search is a read", () => {
  for (const t of ["docs.create@1", "docs.append@1", "docs.replace@1", "docs.comment@1"]) {
    assert.ok(isAction(t));
    assert.ok(isDocWrite(t));
    assert.ok(ownerChoosesEnd(t));
  }
  assert.ok(!isAction("docs.search@1"));
  assert.ok(!isDocWrite("docs.search@1"));
  assert.ok(ownerChoosesEnd("docs.search@1"));
  assert.equal(docWriteWords("docs.create@1"), "create this document");
  assert.equal(docWriteWords("docs.replace@1"), "replace this text in the document");
  assert.equal(docAction("docs.append@1"), "add text to a document");
  assert.equal(docChangeLine("docs.comment@1"), "Comment on one document");
  assert.equal(reviewText("docs.create@1", true), "wants to create a document for you");
});

test("a create the service failed is its failure in Activity, not the permission's (staging E2E, 2026-10-23)", () => {
  // As the server lists it: the client API's outcome, and Embassy's reason.
  const failed = { action: "execute", outcome: "upstream_error", denial_reason: "temporarily_unavailable", records_returned: 0, connector_slug: "google_docs" };
  assert.ok(failedUpstream(failed));
  assert.equal(usedPhrase(failed, "docs.create@1"), "did not go through");
  assert.equal(denialText(failed), "The service was temporarily unavailable, so this did not go through. The agent can try again.");
  assert.doesNotMatch(denialText(failed), /permission/);
  // A failure with a reason the app has no words for is still the service's.
  assert.equal(denialText({ ...failed, denial_reason: "something_new" }), "The service could not complete this. The agent can try again.");
  // A refusal by the permission keeps its words.
  const refused = { ...failed, outcome: "denied_policy", denial_reason: "window_empty" };
  assert.ok(!failedUpstream(refused));
  assert.equal(usedPhrase(refused, "docs.create@1"), "was stopped");
  assert.equal(denialText(refused), "The requested dates are outside the approved window.");
  assert.equal(denialText({ ...refused, denial_reason: "something_new" }), "This use could not be completed under the current permission.");
  assert.equal(denialText({ ...failed, outcome: "grant_inactive", denial_reason: "not_connected" }), "The account is disconnected or needs reconnecting.");
});

test("uses read as documents found and changes made", () => {
  const ok = { action: "query", outcome: "ok", records_returned: 3, connector_slug: "google_docs" };
  assert.equal(usedPhrase(ok, "docs.search@1"), "found 3 documents");
  assert.equal(usedPhrase({ ...ok, records_returned: 0 }, "docs.search@1"), "found no documents");
  const run = { action: "execute", outcome: "ok", records_returned: 1, connector_slug: "google_docs" };
  assert.equal(usedPhrase(run, "docs.create@1"), "created a document");
  assert.equal(usedPhrase(run, "docs.append@1"), "added text to a document");
  assert.equal(usedPhrase(run, "docs.replace@1"), "replaced text in a document");
  assert.equal(usedPhrase(run, "docs.comment@1"), "commented on a document");
});

test("a person's line names documents and document changes", () => {
  assert.equal(seesLine([{ template: "docs.search@1", connector: "google_docs" }], "out"), "Documents");
  assert.equal(
    seesLine(
      [
        { template: "docs.create@1", connector: "google_docs" },
        { template: "email.query@1", connector: "google_gmail" },
      ],
      "in",
    ),
    "Their email and edits documents for you",
  );
});

test("limits name the search, the new title or the text replaced, never the document id or content", () => {
  const scope = (ref: string, params: Record<string, unknown>) => ({ connector: "google_docs", template: "x", ref, params, fields: [] });
  assert.equal(limitLine(scope("docs.search@1", { query: "offsite" }), null), "“offsite”");
  assert.equal(limitLine(scope("docs.create@1", { title: "Agenda", content: "long" }), null), "“Agenda”");
  assert.deepEqual(limitWords(scope("docs.replace@1", { document_id: "abc", find: "Q3", replace_with: "Q4", match_case: false }), null).map((w) => w.text), ["Replaces “Q3”"]);
  assert.deepEqual(limitWords(scope("docs.comment@1", { document_id: "abc", text: "Hi" }), null), []);
});

test("a write is drawn from its inputs, with a link to the document", () => {
  assert.equal(docLink("1aB3-x_Y", "docs.create@1"), "https://docs.google.com/document/d/1aB3-x_Y/edit");
  assert.equal(docLink("../evil", "docs.create@1"), "");
  assert.equal(docQuery("docs.search@1", { query: " offsite " }), "offsite");
  assert.equal(docQuery("email.query@1", { query: "offsite" }), "");
  assert.deepEqual(
    docChangeRows("docs.create@1", { title: "Agenda", content: "# Agenda\n- Intro" }).map((r) => [r.label, r.value]),
    [["Title", "Agenda"], ["Content", "# Agenda\n- Intro"]],
  );
  assert.deepEqual(
    docChangeRows("docs.replace@1", { document_id: "abc", find: "Q3", replace_with: "", match_case: true }).map((r) => r.value),
    ["“Q3”", "Nothing: every match is removed", "Only with the same capitals"],
  );
  assert.deepEqual(docChangeRows("docs.append@1", { document_id: "abc", text: "More" }).map((r) => r.label), ["Adds at the end"]);
  // As write_doc asks it: the text is `content`, the document `document`.
  assert.deepEqual(
    docChangeRows("docs.append@1", { action: "append", document: "abc", content: "Next review: 1 December" }).map((r) => [r.label, r.value]),
    [["Adds at the end", "Next review: 1 December"]],
  );
  assert.deepEqual(docChangeRows("docs.comment@1", { document_id: "abc", text: "Hi" }).map((r) => r.label), ["Comment"]);
  assert.deepEqual(
    docChangeRows("docs.comment@2", { document_id: "abc", text: "Hi", quote: "Q3 plan" }).map((r) => [r.label, r.value]),
    [["About", "“Q3 plan”"], ["Comment", "Hi"]],
  );
});

test("the owner's document card opens the document in Google Docs instead of showing its link", () => {
  const url = "https://docs.google.com/document/d/doc-0/edit";
  const doc = { id: "doc-0", title: "Offsite plan", url, modified_at: "2026-10-02T10:30:00Z", snippet: "We meet in Lisbon." };
  const html = renderToStaticMarkup(createElement(ReviewContent, { content: { records: [doc, { ...doc, id: "doc-1", title: "Budget", url: url.replace("doc-0", "doc-1") }] }, template: "docs.search@1" }));
  // One control per document, in a new tab, without the opener, named for its document.
  assert.equal(html.match(/data-doc-link/g)?.length, 2);
  assert.match(html, /<a class="doc-open" href="https:\/\/docs\.google\.com\/document\/d\/doc-0\/edit" target="_blank" rel="noopener noreferrer" data-doc-link="true" aria-label="Open Offsite plan in Google Docs">/);
  assert.match(html, /aria-label="Open Budget in Google Docs"/);
  assert.match(html, />Open in Google Docs</);
  // No raw "Link" row; the address stays under All fields.
  assert.doesNotMatch(html, /<dt>Link<\/dt>/);
  assert.match(html, /All fields/);
});

test("only a Google Docs https link becomes the control; a Notion page or a share link's reader keeps the raw link", () => {
  const plain = renderToStaticMarkup(createElement(RecordCard, { kind: "document", record: { title: "Plan", url: "javascript:alert(1)" } }));
  assert.doesNotMatch(plain, /data-doc-link|href=/);
  const notion = renderToStaticMarkup(createElement(RecordCard, { kind: "document", record: { title: "Plan", url: "https://www.notion.so/synthetic/Plan" } }));
  assert.doesNotMatch(notion, /data-doc-link|Google Docs/);
  assert.match(notion, /<dt>Link<\/dt><dd>https:\/\/www\.notion\.so\/synthetic\/Plan<\/dd>/);
  const shared = renderToStaticMarkup(
    createElement(ReviewContent, { content: { records: [{ title: "Plan", url: "https://docs.google.com/document/d/x/edit" }] }, template: "docs.search@1", openDocs: false }),
  );
  assert.doesNotMatch(shared, /data-doc-link/);
  assert.match(shared, /<dt>Link<\/dt><dd>https:\/\/docs\.google\.com\/document\/d\/x\/edit<\/dd>/);
});

test("a write request's document opens with the same control", () => {
  const html = renderToStaticMarkup(createElement(OpenInDocs, { url: docLink("abc", "docs.append@1") }));
  assert.equal(html, renderToStaticMarkup(createElement(OpenInDocs, { url: "https://docs.google.com/document/d/abc/edit" })));
  assert.match(html, /class="doc-open".*rel="noopener noreferrer".*class="doc-open-mark".*Open in Google Docs<svg data-icon="external".*<\/a>$/);
  assert.equal(docsHref("http://docs.google.com/x"), "");
  for (const bad of ["https://docs.google.com.evil.test/x", "https://docs.google.com@evil.test/x", "https://user@docs.google.com/x", "https://docs.google.com:8443/x", "javascript:alert(1)"])
    assert.equal(docsHref(bad), "", bad);
  assert.equal(renderToStaticMarkup(createElement(OpenInDocs, { url: "" })), "");
});

test("a waiting send or add is drawn from the write it holds", () => {
  const event = firstWriteParams({ title: "Coffee with Sam", from: "2026-11-12T15:00:00Z", to: "2026-11-12T15:30:00Z", timezone: "Europe/London" });
  assert.deepEqual(event, { title: "Coffee with Sam", start: "2026-11-12T15:00:00Z", end: "2026-11-12T15:30:00Z", timezone: "Europe/London" });
  assert.equal(actionValues("event", event).title, "Coffee with Sam");
  const email = { to: ["hello@example.com"], subject: "Lunch Friday?", body: "I'm free at 12." };
  assert.deepEqual(firstWriteParams(email), email);
  assert.deepEqual(actionValues("email", email), { to: "hello@example.com", subject: "Lunch Friday?", body: "I'm free at 12." });
  assert.deepEqual(firstWriteParams(null), {});
});
