// Which of the owner's accounts can answer a request: a device calendar (an
// iPhone's or iPad's, connected in the Apple app) stands in for Google
// Calendar on the reads and adds it serves, as the Apple app and the service
// decide (`ApprovalAccounts.serves`, `bundle.serves`).
import "./catalog";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { usableAccounts } from "../app/pages/accounts";
import { providerLine, providerName } from "../app/pages/signIns";
import { serves, type Connection } from "../app/types";

const account = (id: string, connector_slug: string, more: Partial<Connection> = {}): Connection =>
  ({ id, connector_slug, connector_display_name: connector_slug, external_account_label: id, status: "connected", ...more }) as Connection;

const google = account("work@example.test", "google_calendar", { backend: "composio.sessions" });
const iphone = account("Ben’s iPhone", "envoy_calendar", { backend: "internal.calendar" });

test("a device calendar serves calendar reads and adds, never busy times or other connectors", () => {
  for (const ref of ["calendar.read@1", "calendar.write@1", "calendar.events@2", "calendar.create_event@1"]) assert.ok(serves(iphone, "google_calendar", ref), ref);
  assert.ok(!serves(iphone, "google_calendar", "calendar.availability@1"));
  assert.ok(!serves(iphone, "gmail", "email.read@1"));
  assert.ok(!serves(google, "gmail", "calendar.read@1"));
  assert.ok(serves(google, "google_calendar", "calendar.availability@1"));
});

test("a device-only owner and a mixed owner can both approve; a disconnected or signed-out device cannot", () => {
  assert.deepEqual(usableAccounts([iphone], "google_calendar", "calendar.read@1").map((c) => c.id), [iphone.id]);
  assert.deepEqual(usableAccounts([google, iphone], "google_calendar", "calendar.write@1").map((c) => c.id), [google.id, iphone.id]);
  assert.deepEqual(usableAccounts([google, iphone], "google_calendar", "calendar.availability@1").map((c) => c.id), [google.id]);
  // Listed without its binding, it is still on its own backend.
  assert.equal(usableAccounts([{ ...iphone, backend: null }], "google_calendar", "calendar.read@1").length, 1);
  for (const status of ["revoked", "needs_reauth", "disabled"] as const)
    assert.equal(usableAccounts([{ ...iphone, status }], "google_calendar", "calendar.read@1").length, 0, status);
});

test("a custom connector's account is named by its own title, not as Data · Data", () => {
  const echo = account("Echo test account", "@stagingtest/echo", { connector_display_name: "Echo" });
  assert.equal(providerName(echo), "Echo");
  assert.equal(providerLine([echo], "Echo"), "Echo");
  const gmail = account("me@example.test", "google_gmail");
  assert.equal(providerLine([gmail, google], providerName(gmail)), "Google · Gmail, Calendar");
});
