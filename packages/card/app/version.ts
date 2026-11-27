import { VERSION_URI } from "./uris.ts";

export { VERSION_URI };
export function loadedBuild() {
  return document.querySelector<HTMLMetaElement>('meta[name="embassys-app-build"]')?.content || "";
}

export class CardVersion {
  busy = false; disposed = false; lastCheck = -Infinity;
  abort = new AbortController();
  build: string; read: (uri: string, signal: AbortSignal) => Promise<unknown>;
  changed: (outdated: boolean) => void; now: () => number;
  constructor(
    build: string,
    read: (uri: string, signal: AbortSignal) => Promise<unknown>,
    changed: (outdated: boolean) => void,
    now = () => Date.now(),
  ) { this.build = build; this.read = read; this.changed = changed; this.now = now; }
  async check() {
    if (this.disposed || this.busy || !this.build || this.now() - this.lastCheck < 60000) return;
    this.busy = true; this.lastCheck = this.now();
    try {
      const result = await this.read(VERSION_URI, this.abort.signal) as {
        contents?: {uri?: string; mimeType?: string; text?: string}[];
      };
      const content = result.contents?.find(item => item.uri === VERSION_URI && item.mimeType === "application/json");
      const value = JSON.parse(content?.text && content.text.length < 4096 ? content.text : "null");
      if (!this.disposed && value?.schema_version === 1 && typeof value.build === "string" && /^[a-f0-9]{16}$/.test(value.build)
        && /^ui:\/\/embassys\/request-[a-f0-9]{16}\.html$/.test(value.resource_uri)) {
        this.changed(value.build !== this.build);
      }
    } catch { /* An unsupported host or unavailable server must not erase results or interrupt polling. */ }
    finally { this.busy = false; }
  }
  stop() { this.disposed = true; this.abort.abort(); }
}
