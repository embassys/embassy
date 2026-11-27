/**
 * Reporting a person or a server to Embassys (D144). The report goes to
 * central (`CentralClient.report`), which counts reports against each server
 * so Embassys can see a server whose people are reported often. It names the
 * reported server, and the person's handle there when it is about a person;
 * why (a category, and the reporter's own words when they give any); what was
 * asked when it is about a request; and the reporter as the keyring's keyed
 * hash of their ID, so central can count distinct reporters and never learns
 * who they are. Someone here is reported as a person on this server, by
 * their username.
 */
import { CentralError, type Federation, type ReportCategory } from '@embassys/central';
import type { Keyring } from '@embassys/core';
import type { Id } from '@embassys/storage';
import type { Log } from './log.ts';

export interface ReportsOptions {
  federation: Federation | null;
  /** This server's name in the directory; null when it has not joined. */
  name: string | null;
  keyring: Keyring;
  log: Log;
}

/** What is reported: a person on a server (this one for someone here), or the whole server. */
export interface Reported {
  server: string;
  handle: string | null;
}

export type ReportOutcome =
  | { sent: true; id: string; duplicate: boolean }
  | { sent: false; reason: 'not_federated' | 'central_unavailable' | 'tenant_not_found' };

export class Reports {
  private readonly options: ReportsOptions;

  constructor(options: ReportsOptions) {
    this.options = options;
  }

  /** Whether reports reach Embassys from here: only once the server joined. */
  get available(): boolean {
    return this.options.federation !== null && this.options.name !== null;
  }

  async send(
    reporterId: Id<'user'>,
    reported: Reported,
    why: { category: ReportCategory; note: string | null; capability: string | null },
  ): Promise<ReportOutcome> {
    const { federation, name, keyring, log } = this.options;
    if (!federation || !name) return { sent: false, reason: 'not_federated' };
    try {
      const receipt = await federation.central.report({
        ...reported,
        ...why,
        // Its own prefix, so the hash can't be matched with an address's.
        reporter: await keyring.hashAddress(`reporter:${reporterId}`),
      });
      return { sent: true, id: receipt.id, duplicate: receipt.status === 'duplicate' };
    } catch (failure) {
      if (failure instanceof CentralError && failure.reason === 'tenant_not_found')
        return { sent: false, reason: 'tenant_not_found' };
      log.error('report.not_sent', {
        reason: failure instanceof CentralError ? failure.reason : 'unreachable',
      });
      return { sent: false, reason: 'central_unavailable' };
    }
  }
}
