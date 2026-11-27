// A location read, as the card follows it. The card shows the reading it
// received for as long as this device keeps a copy, and never takes a new one
// by itself: following a request returns that request's reading, and once the
// service has dropped it (after about ten minutes) the follow ends as expired.
// A new reading is the user's choice, through "Get current location".

import type { Continuation, StatusValue } from "./types.ts";

/** Following a location request after the service dropped its reading. */
export function readingExpired(value: Pick<StatusValue, "status" | "code">) {
  return value.status === "expired" && value.code === "result_expired";
}

/** Whether a template (any version) is a location read. */
export function isLocationTemplate(template: string | undefined) {
  return !!template && template.split("@")[0] === "location.read";
}

/**
 * The call behind "Get current location": `read_location` for the same person,
 * with the same purpose, and never a `request_id` -- a fresh call takes a new
 * reading under an approved permission, or asks again if there is none.
 */
export function currentLocationCall(repeat: Continuation | undefined, input: Record<string, unknown> | undefined) {
  const from = repeat?.tool === "read_location" ? repeat.arguments : input;
  const target = from?.target;
  if (typeof target !== "string" || !target) return undefined;
  const purpose = typeof from?.purpose === "string" && from.purpose ? from.purpose : undefined;
  return {name: "read_location", arguments: purpose ? {target, purpose} : {target}};
}

/** The end states under which a new reading can be asked for. */
export function offersCurrentLocation(value: Pick<StatusValue, "status" | "code">) {
  return value.status === "succeeded" || readingExpired(value)
    || (value.status === "failed" && value.code === "location_unavailable");
}
