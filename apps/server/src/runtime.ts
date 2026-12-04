/**
 * The server over time (D95): what is built for the settings row, kept
 * while the row stays the same and built again when it changes or a part of
 * it asked to be retried; the work that runs after a response (the scheduled
 * job when it is due, a headless server joining the federation); and a way
 * to wait for all of it, which `embassy.fetch` hands the platform's
 * `waitUntil` after each response.
 */
import type { EmbassyAuth } from '@embassys/auth';
import type { RateLimitStore } from '@embassys/storage';
import type { Hono } from 'hono';
import { messageOf, type Log } from './log.ts';
import type { Guests } from './guests.ts';
import type { McpEvents } from './mcp-events.ts';
import type { Notifier } from './notifications.ts';
import type { Env } from './principal.ts';
import type { LoadedSettings, Settings } from './settings.ts';

/** How often requests run the scheduled job, at most, across every instance (D30). */
const JOBS_EVERY_SECONDS = 5 * 60;

/** The server built for one settings row. */
export interface Server {
  app: Hono<Env>;
  auth: EmbassyAuth;
  notifier: Notifier;
  events: McpEvents;
  guests: Guests;
  /** Deletes stand-ins that never asked anything (D133); how many went. */
  sweepStandIns: (now?: Date) => Promise<number>;
  /** Deletes accounts whose address was never confirmed, a day on (D191); how many went. */
  sweepUnconfirmed: (now?: Date) => Promise<number>;
  /** Writes lost while running become `unknown`, and unknown ones are asked of their providers (D244). */
  reconcileWrites: () => Promise<{ lapsed: number; resolved: number }>;
  /** Writes the access-log rows and audit events the outbox keeps (D245). */
  drainAudit: () => Promise<{ recorded: number; waiting: number }>;
  /** Deletes expired external attachment blobs from `scale.blobs` before DB rows are swept (D271). */
  sweepUploads: (now?: Date) => Promise<number>;
  /** When to build the server again, because a part of it did not answer. */
  retryAt?: number | undefined;
  /** Registers with central, or has it re-read this server, as the deployment says (D66). */
  announce?: { key: string; run: () => Promise<void> } | undefined;
}

export interface RuntimeOptions {
  settings: Settings;
  build: (loaded: LoadedSettings) => Promise<Server>;
  /** Where instances agree who runs the job after a request. */
  rateLimits: RateLimitStore;
  /** The scheduled job. */
  jobs: () => Promise<unknown>;
  /** Whether requests run the job when it is due (D30); off when a deployment schedules it. */
  jobsAfterRequests: boolean;
  log: Log;
}

export class EmbassyRuntime {
  private readonly options: RuntimeOptions;
  private current: { raw: string; server: Promise<Server>; retryAt?: number } | null = null;
  private pending: Promise<void> = Promise.resolve();
  /** When this instance last looked whether the job is due: requests in between touch nothing. */
  private lookedAt = 0;
  /** What this instance last told central, and when; a failure is tried again five minutes later. */
  private announced: { key: string; at: number; done: boolean } | null = null;

  constructor(options: RuntimeOptions) {
    this.options = options;
  }

  /**
   * The server for the settings row `raw`, or for the stored row when it is
   * left out; null before setup. A failed build is retried on the next call.
   */
  async server(raw?: string): Promise<Server | null> {
    const row = raw ?? (await this.options.settings.raw());
    if (row === null) return null;
    return this.serverFor(row);
  }

  private serverFor(raw: string): Promise<Server> {
    const { settings, build } = this.options;
    // Built without a part that did not answer (the sign-in provider): built again later.
    const stale = this.current?.retryAt !== undefined && Date.now() >= this.current.retryAt;
    if (this.current?.raw !== raw || stale) {
      const server = settings.open(raw).then((value) => build({ raw, settings: value }));
      server.then(
        (built) => {
          if (this.current?.server === server && built.retryAt !== undefined)
            this.current.retryAt = built.retryAt;
        },
        () => {
          if (this.current?.server === server) this.current = null;
        },
      );
      this.current = { raw, server };
    }
    return this.current.server;
  }

  /** Runs `task` beside the requests; `idle()` waits for it, and a failure is logged. */
  after(event: string, task: Promise<unknown>): void {
    const settled = task.then(
      () => undefined,
      (error: unknown) => this.options.log.error(event, { message: messageOf(error) }),
    );
    this.pending = Promise.all([this.pending, settled]).then(() => undefined);
  }

  /** What runs after a response `server` gave: the job when due, and joining the federation. */
  served(server: Server): void {
    this.jobsAfterRequest();
    this.announceAfterRequest(server);
  }

  /**
   * Settles once the work beside requests is done: Better Auth's start-up
   * writes, notifications recorded and sent after the response, and what
   * `after` started.
   */
  async idle(): Promise<void> {
    const server = await this.current?.server.catch(() => null);
    await server?.auth.ready().then(
      () => undefined,
      () => undefined,
    );
    await server?.notifier.idle();
    await this.pending;
  }

  /**
   * Runs the job after the response when it last ran over five minutes ago,
   * so a server with no scheduler still deletes what expired and retries what
   * failed (D30). Each instance looks once in that time, and the first to
   * count in the window runs it.
   */
  private jobsAfterRequest(): void {
    const { jobsAfterRequests, rateLimits, jobs } = this.options;
    if (!jobsAfterRequests) return;
    const at = Date.now();
    if (at - this.lookedAt < JOBS_EVERY_SECONDS * 1000) return;
    this.lookedAt = at;
    this.after(
      'jobs.after_request_failed',
      (async () => {
        if ((await rateLimits.hit('jobs:after-request', JOBS_EVERY_SECONDS, new Date(at))) > 1)
          return;
        await jobs();
      })(),
    );
  }

  /** A headless server joins the federation by itself (D66), once, and again after a failure. */
  private announceAfterRequest(server: Server): void {
    const announce = server.announce;
    if (!announce) return;
    const at = Date.now();
    const last = this.announced;
    if (last?.key === announce.key && (last.done || at - last.at < JOBS_EVERY_SECONDS * 1000))
      return;
    const mark = { key: announce.key, at, done: false };
    this.announced = mark;
    this.after(
      'federation.join_failed',
      announce.run().then(() => {
        mark.done = true;
      }),
    );
  }
}
