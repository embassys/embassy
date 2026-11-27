import type { App } from "@modelcontextprotocol/ext-apps";
import { PollingSchedule } from "./polling.ts";
import type { DetailValue, StatusValue, ToolResult } from "./types.ts";

type Receive = (value: DetailValue) => void;
type Item = {
  index: number | string; args: Record<string, unknown>; value: DetailValue; polling: PollingSchedule;
  receive?: Receive; executionId?: string; terminal?: boolean; paused?: boolean; busy?: boolean; lastCheck?: number;
};

// One visible email at a time. Reopening it resumes the same durable review.
export class RecordDetails {
  app: App;
  unpack: (result: ToolResult) => StatusValue;
  items = new Map<number | string, Item>();
  executionId: string | undefined;
  active: Item | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  disposed = false;
  released?: (index: number, value: DetailValue) => void;
  // Results from the action tools are followed by repeating the same detail
  // call, which resumes the same detail request; the generic status tool is
  // not served beside them.
  repeat = false;
  constructor(app: App, unpack: (result: ToolResult) => StatusValue, released?: (index: number, value: DetailValue) => void) {
    this.app = app; this.unpack = unpack; this.released = released;
  }
  reset(executionId: string | undefined) {
    if (this.executionId === executionId) return;
    this.detach(); this.items.clear(); this.executionId = executionId;
  }
  detach() { clearTimeout(this.timer); this.active = undefined; }
  open(index: number, receive: Receive) { return this.start(index, receive, {record_index:index}); }
  openAttachment(executionId: string | undefined, recordIndex: number, attachmentIndex: number, receive: Receive) {
    return this.start(`file:${executionId}:${recordIndex}:${attachmentIndex}`, receive,
      {execution_id:executionId, record_index:recordIndex, attachment_index:attachmentIndex});
  }
  async openLink(url: string) {
    const identifier = new URL(url).hash.slice(1).split('/')[0];
    const file = this.repeat ? [...this.items.values()].find(item => item.executionId === identifier && Object.hasOwn(item.args, "attachment_index")) : undefined;
    const value = this.unpack(await this.app.callServerTool(file ? {name:"get_attachment_download", arguments:file.args}
      : {name:"get_execution_status", arguments:{execution_id:identifier}}) as ToolResult);
    if (value.status !== 'succeeded' || !value.download_url) throw new Error('download_unavailable');
    return this.app.openLink({url:value.download_url});
  }
  start(key: number | string, receive: Receive, args: Record<string, unknown>) {
    this.detach();
    let item = this.items.get(key);
    if (!item) { item = {index:key, args, value:{status:"loading"}, polling:new PollingSchedule()}; this.items.set(key, item); }
    item.receive = receive; this.active = item; receive(item.value);
    if (!item.terminal) void this.check(item);
    const opened = item;
    return () => { if (this.active === opened) this.detach(); };
  }
  retry() {
    if (!this.active) return;
    this.active.paused = false; this.active.polling.reset(); this.active.receive?.({status:"loading"}); void this.check(this.active);
  }
  focus() {
    clearTimeout(this.timer);
    if (this.active && !document.hidden) void this.check(this.active);
  }
  async check(item: Item) {
    if (this.disposed || this.active !== item || item.busy || item.terminal || item.paused || document.hidden) return;
    clearTimeout(this.timer);
    const remaining = 1000 - (performance.now() - (item.lastCheck ?? -Infinity));
    if (remaining > 0) { this.timer = setTimeout(() => this.check(item), remaining); return; }
    item.busy = true; item.lastCheck = performance.now();
    try {
      const result = await this.app.callServerTool(item.executionId && !this.repeat
        ? {name:"get_execution_status", arguments:{execution_id:item.executionId}}
        : {name:Object.hasOwn(item.args, "attachment_index") ? "get_attachment_download" : "get_record_details", arguments:{execution_id:this.executionId, ...item.args}});
      const value = this.unpack(result as ToolResult);
      if (this.disposed || this.items.get(item.index) !== item) return;
      item.executionId = value.execution_id || value.review_id;
      item.terminal = value.terminal === true || !["pending_review", "running"].includes(value.status);
      item.value = value;
      if (value.status === "succeeded") {
        const records = value.data?.records || [];
        item.value = {...value, record:records[value.execution_id === this.executionId ? item.args.record_index as number : 0]};
        if (typeof item.index === "number" && item.value.record) this.released?.(item.index, item.value);
      }
      item.polling.completed();
    } catch {
      item.paused = true; item.value = {status:"check_error"};
    } finally {
      item.busy = false;
      if (!this.disposed && this.active === item) {
        item.receive?.(item.value);
        if (!item.terminal && !item.paused && !document.hidden) this.timer = setTimeout(() => this.check(item), item.polling.delay(item.value.expires_at ?? undefined));
      }
    }
  }
  stop() { this.disposed = true; this.detach(); }
}
