// A location request: where the owner is, asked of one device each time, which
// is connected in Embassys' phone app, never on the web.
import { type Connection } from "../../types";

/** Why no location device can answer yet. Devices are connected in the Embassys app on them, never on the web. */
export function missingDevice(devices: Connection[]): { state: "device"; reason: string; action: string } {
  const quiet = devices.filter((c) => c.status === "needs_reauth");
  return {
    state: "device",
    reason:
      quiet.length === 1
        ? `Open Embassys on ${quiet[0]!.external_account_label} to connect it again, or on another phone you carry.`
        : "Open Embassys on the phone you carry to connect it there.",
    action: "",
  };
}
