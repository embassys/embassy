/**
 * Ordered background work queue: runs tasks after a response, one at a time in
 * submission order, logging failures without breaking the request that queued
 * them. Used by `DomainEvents`, `McpEvents`, `Guests`, `Blocks`, `ShareLinks`,
 * and `Notifier`, and awaited by `EmbassyRuntime.idle()`.
 */
import { messageOf, type Log } from './log.ts';

export class BackgroundQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly log: Log;

  constructor(log: Log) {
    this.log = log;
  }

  /** Queues `task` to run after any earlier tasks; failures are logged under `event`. */
  enqueue(task: () => Promise<void>, event = 'background.failed'): void {
    this.chain = this.chain.then(task).catch((error: unknown) => {
      this.log.error(event, { message: messageOf(error) });
    });
  }

  /** Resolves once every task queued so far (including tasks queued while waiting) has settled. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await chain;
      if (chain === this.chain) return;
    }
  }
}
