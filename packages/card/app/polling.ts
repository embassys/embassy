// Wall time within a mounted stage. Hidden time counts; focus checks do not
// restart the fast window. A new approval stage or explicit retry does.
export class PollingSchedule {
  now: () => number;
  started = 0;
  interval = 5000;
  constructor(now: () => number = () => performance.now()) {
    this.now = now;
    this.reset();
  }
  reset() { this.started = this.now(); this.interval = 5000; }
  completed() {
    this.interval = this.now() - this.started < 180000 ? 5000 : Math.min(this.interval * 2, 600000);
  }
  delay(expiresAt?: string, now = Date.now()) {
    const remaining = Date.parse(expiresAt ?? "") - now;
    // Check at a known review deadline rather than sleeping past it. The
    // server, not the device clock, decides expiry. Avoid a hot loop on skew.
    return remaining > 0 ? Math.min(this.interval, Math.max(1000, remaining)) : this.interval;
  }
}
