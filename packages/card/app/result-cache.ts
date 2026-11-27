import type { StatusValue } from "./types.ts";

const PREFIX = "embassys:released-results:v1:";
const MAX_COPIES = 20;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_COPY_BYTES = 2 * 1024 * 1024;
const MAX_ENDINGS = 50;
type Identity = { request_id?: string; execution_id?: string };
type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
type Copy = { version: 1; savedAt: number; value: StatusValue };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

// Which tool result an ending answered, as a replay of that result shows it
// again: its read or review, else its request and status. A request is a
// permission, which a new call under it shares; a new read under it is
// another call, whose ending is its own.
export function endingKey(value: Pick<StatusValue, "execution_id" | "review_id" | "request_id" | "status">): string | undefined {
  const read = value.execution_id || value.review_id;
  if (read) return "execution:" + read;
  return value.request_id ? "request:" + value.request_id + ":" + value.status : undefined;
}

// Persist only results already released to this card. Live permissions,
// pending reviews and short-lived download links are not saved results.
export function resultSnapshot(value: StatusValue): StatusValue {
  const { download_url: _dataUrl, ...data } = value.data || {};
  const { download_url: _viewUrl, ...view } = value.view || {};
  return JSON.parse(JSON.stringify({
    status: "succeeded", terminal: true, stage: "complete",
    request_id: value.request_id, execution_id: value.execution_id,
    owner: value.owner, access_until: value.access_until, access_once: value.access_once, template: value.template,
    data, view,
  }));
}

function parse(raw: string | null): Copy | undefined {
  if (!raw || raw.length * 2 > MAX_COPY_BYTES) return;
  const copy = JSON.parse(raw);
  if (!object(copy) || copy.version !== 1 || !Number.isFinite(copy.savedAt)) return;
  const value = copy.value;
  if (!object(value) || value.status !== "succeeded" || typeof value.execution_id !== "string"
    || !value.execution_id || !object(value.data) || !object(value.view)) return;
  if (value.request_id !== undefined && typeof value.request_id !== "string") return;
  if (value.data.records !== undefined && (!Array.isArray(value.data.records) || !value.data.records.every(object))) return;
  if (value.data.busy !== undefined && (!Array.isArray(value.data.busy) || !value.data.busy.every(item =>
    object(item) && typeof item.start === "string" && typeof item.end === "string"))) return;
  if (value.view.record_details !== undefined && (!Array.isArray(value.view.record_details) || !value.view.record_details.every(item =>
    object(item) && Number.isInteger(item.index) && typeof item.state === "string"))) return;
  return copy as Copy;
}

// The host may block storage entirely, partition it by UI resource, or evict
// it. Every operation is optional; failure leaves normal server restoration.
export class ResultCache {
  storage: () => Store;
  constructor(storage: () => Store = () => window.localStorage) { this.storage = storage; }

  load(identity: Identity): StatusValue | undefined {
    try {
      const store = this.storage();
      const id = identity.execution_id || (identity.request_id && store.getItem(PREFIX + "request:" + identity.request_id));
      if (!id) return;
      const copy = parse(store.getItem(PREFIX + "execution:" + id));
      if (!copy || copy.value.execution_id !== id
        || (identity.request_id && copy.value.request_id !== identity.request_id)) return;
      return resultSnapshot(copy.value);
    } catch { return; }
  }

  beforeCursor(cursor: string): StatusValue | undefined {
    try {
      const id = this.storage().getItem(PREFIX + "cursor:" + cursor);
      return id ? this.load({execution_id:id}) : undefined;
    } catch { return; }
  }

  // How an action tool's call ended, by the tool result it answered
  // (`endingKey`): only the status fields, never results. A replayed card
  // shows it instead of calling the tool again. A success is remembered as
  // completed with its result unavailable, for when the saved copy itself is gone.
  end(ids: (string | undefined)[], value: StatusValue) {
    const kept = ["status", "stage", "code", "owner", "template", "request_id", "execution_id", "accounts", "last_known_status"] as const;
    const outcome: Record<string, unknown> = {terminal: true};
    for (const key of kept) if (value[key] !== undefined) outcome[key] = value[key];
    if (value.status === "succeeded") Object.assign(outcome, {status: "result_unavailable", last_known_status: "succeeded"});
    try {
      const store = this.storage(), raw = JSON.stringify({version: 1, savedAt: Date.now(), value: outcome});
      if (raw.length > 8192) return;
      const names = Array.from({length: store.length}, (_, i) => store.key(i))
        .filter((name): name is string => !!name?.startsWith(PREFIX + "ended:"))
        .map(name => { let at = 0; try { at = JSON.parse(store.getItem(name) || "").savedAt || 0; } catch { /* Corrupt entries go first. */ } return {name, at}; })
        .sort((a, b) => a.at - b.at);
      while (names.length >= MAX_ENDINGS) store.removeItem(names.shift()!.name);
      for (const id of ids) if (id) store.setItem(PREFIX + "ended:" + id, raw);
    } catch { /* Without storage a replayed card checks the server again. */ }
  }

  ended(ids: (string | undefined)[]): StatusValue | undefined {
    try {
      for (const id of ids) {
        if (!id) continue;
        const copy = JSON.parse(this.storage().getItem(PREFIX + "ended:" + id) || "null");
        const value = object(copy) && copy.version === 1 ? copy.value : undefined;
        if (object(value) && typeof value.status === "string" && value.terminal === true) return value as StatusValue;
      }
    } catch { /* Fall back to the server. */ }
    return;
  }

  save(value: StatusValue): boolean {
    if (value.status !== "succeeded" || !value.execution_id || !object(value.data)) return false;
    try {
      const snapshot = resultSnapshot(value);
      const raw = JSON.stringify({ version: 1, savedAt: Date.now(), value: snapshot });
      if (raw.length * 2 > MAX_COPY_BYTES) return false;
      const store = this.storage(), key = PREFIX + "execution:" + value.execution_id;
      const copies: {key: string; raw: string; savedAt: number}[] = [];
      for (let i = 0; i < store.length; i++) {
        const other = store.key(i);
        if (!other?.startsWith(PREFIX + "execution:") || other === key) continue;
        const text = store.getItem(other) || "";
        let savedAt = 0;
        try { savedAt = parse(text)?.savedAt || 0; } catch { /* Corrupt entries are evicted first. */ }
        copies.push({key: other, raw: text, savedAt});
      }
      copies.sort((a, b) => a.savedAt - b.savedAt);
      let bytes = (raw.length + copies.reduce((sum, copy) => sum + copy.raw.length, 0)) * 2;
      while (copies.length >= MAX_COPIES || bytes > MAX_BYTES) {
        const oldest = copies.shift();
        if (!oldest) break;
        bytes -= oldest.raw.length * 2;
        let copy: Copy | undefined;
        try { copy = parse(oldest.raw); } catch { /* No alias to remove. */ }
        const alias = copy?.value.request_id && PREFIX + "request:" + copy.value.request_id;
        if (alias && store.getItem(alias) === copy?.value.execution_id) store.removeItem(alias);
        const cursors = Array.from({length:store.length}, (_, i) => store.key(i))
          .filter((name): name is string => !!name?.startsWith(PREFIX + "cursor:") && store.getItem(name) === copy?.value.execution_id);
        for (const cursor of cursors) store.removeItem(cursor);
        store.removeItem(oldest.key);
      }
      store.setItem(key, raw);
      if (value.request_id) store.setItem(PREFIX + "request:" + value.request_id, value.execution_id);
      if (typeof snapshot.data?.next_cursor === "string")
        store.setItem(PREFIX + "cursor:" + snapshot.data.next_cursor, value.execution_id);
      return true;
    } catch { return false; }
  }
}
