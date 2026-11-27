// Changing a permission only towards less access (2026-10-14): End it sooner
// offers only ends before the current one, Ask for longer only lengths the
// template allows, and a permission a longer one replaced says so.
import "./catalog";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { longerChoices, soonerChoices } from "../app/pages/PermChange";
import { endedText } from "../app/pages/model";
import type { AccessGrant } from "../app/types";

const now = new Date(2026, 9, 14, 10, 0);
const at = (days: number) => {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  return d;
};

test("end it sooner offers only ends after now and before the current end", () => {
  assert.deepEqual(soonerChoices(null, now).map((c) => c.label), ["End of today", "Tomorrow", "In 3 days", "In a week", "In 30 days"]);
  assert.deepEqual(soonerChoices(at(5), now).map((c) => c.label), ["End of today", "Tomorrow", "In 3 days"]);
  // Ending later today leaves nothing earlier to offer than its own end.
  assert.deepEqual(soonerChoices(new Date(2026, 9, 14, 18, 0), now), []);
  // Each choice ends its local day, a minute before midnight.
  const tomorrow = soonerChoices(null, now)[1]!.at;
  assert.equal(tomorrow.getDate(), 15);
  assert.equal(tomorrow.getHours(), 23);
});

test("ask for longer offers 7, 30 and 90 days, up to the template's longest", () => {
  assert.deepEqual(longerChoices(undefined), [7, 30, 90]);
  assert.deepEqual(longerChoices(30), [7, 30]);
  assert.deepEqual(longerChoices(365), [7, 30, 90]);
});

test("a permission a longer one replaced says so; another ended one says when", () => {
  const g = { status: "revoked", revoked_at: "2026-10-14T09:00:00Z", valid_until: null } as unknown as AccessGrant;
  assert.equal(endedText({ ...g, revoke_reason: "extended" }), "Replaced by a longer one");
  assert.match(endedText({ ...g, revoke_reason: "Ended from the Embassys app" }), /^Ended /);
});
