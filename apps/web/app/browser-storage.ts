// What the app leaves in the browser when someone signs out (D228): nothing
// in sessionStorage or localStorage, so the next person at this browser finds
// no address being signed in, no draft, no other server's session and no
// progress through the admin guide. The firewall's own script writes its keys
// again on the next page. IndexedDB is left alone: the app keeps nothing
// there, and a device's keys are not in the browser's storage at all (D198,
// they come from its passkey each time).

/**
 * Where this browser remembers the passkey it asked to join with (D206), kept
 * across a sign-out so it never approves its own ask: a passkey's ID, which
 * is no sign-in and opens nothing.
 */
export const JOIN_KEY = "embassy.join";

/** What survives a sign-out. */
const KEPT = [JOIN_KEY];

/** The two storages of this page, those the browser lets it reach. */
function storages(): Storage[] {
  const found: Storage[] = [];
  for (const get of [() => sessionStorage, () => localStorage]) {
    try {
      found.push(get());
    } catch {
      // Storage refused (a sandboxed frame, blocked cookies): nothing kept there.
    }
  }
  return found;
}

/**
 * Empties sessionStorage and localStorage as someone signs out (D228), but
 * for the ask to join (`JOIN_KEY`). Call it before the page goes to the
 * sign-in page or the provider's logout. They are emptied again as the page
 * goes (`leaving`): the router keeps its scroll positions in sessionStorage then.
 */
export function clearBrowserStorage({
  stores = storages(),
  leaving = true,
}: {
  stores?: Storage[];
  /** False where the page stays, showing the sign-in in place. */
  leaving?: boolean;
} = {}): void {
  empty(stores);
  if (leaving && typeof addEventListener === "function")
    addEventListener("pagehide", () => empty(stores), { once: true });
}

function empty(stores: Storage[]): void {
  for (const store of stores) {
    try {
      const kept = KEPT.flatMap((key) => {
        const value = store.getItem(key);
        return value === null ? [] : [[key, value] as const];
      });
      store.clear();
      for (const [key, value] of kept) store.setItem(key, value);
    } catch {
      // A storage that refuses keeps nothing of ours anyway.
    }
  }
}
