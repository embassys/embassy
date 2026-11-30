/**
 * Reads held for someone to check before the holder's assistant gets them:
 * by the holder (Ask me), or the owner where they check each result. The
 * reviewer sees the read again by ID, or a held
 * attachment's file, and confirms or refuses it.
 */
import type { Execution, Permission, Id } from '@embassys/storage';
import type { RunResult } from '../access.ts';
import { AccessError } from '../errors.ts';
import type { AttachmentFile, Downloads } from './downloads.ts';
import { keptGrant } from './kept-reads.ts';
import type { Gate } from './gate.ts';
import { statusOf } from './policy/terms.ts';
import { sha256, type Clock } from './shared.ts';
import type { PermissionsOptions } from './types.ts';

type Needs = Pick<PermissionsOptions, 'store' | 'executions' | 'access'>;

export class ReadReviews {
  private readonly options: Needs;
  private readonly gate: Gate;
  private readonly downloads: Downloads;
  /** A held write's review, which answers for an ID that is no read. */
  private readonly writeReview: (userId: Id<'user'>, id: Id<'action'>) => Promise<unknown>;
  private readonly clock: Clock;

  constructor(
    options: Needs,
    gate: Gate,
    downloads: Downloads,
    writeReview: (userId: Id<'user'>, id: Id<'action'>) => Promise<unknown>,
    clock: Clock,
  ) {
    this.options = options;
    this.gate = gate;
    this.downloads = downloads;
    this.writeReview = writeReview;
    this.clock = clock;
  }

  /**
   * Reads held for this person to check that are still kept, oldest first:
   * as holder (Ask me), and as owner where they approve each one.
   */
  async heldReads(reviewerId: Id<'user'>): Promise<Execution[]> {
    const { executions } = this.options;
    return executions ? executions.held(reviewerId, this.clock.now()) : [];
  }

  /** A read held for this person to check that still waits for them, and its permission. */
  private async heldFor(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
  ): Promise<{ execution: Execution; permission: Permission }> {
    const { executions, store } = this.options;
    const held = executions ? await executions.get(executionId) : null;
    if (!held || held.reviewerId !== reviewerId || held.review === null || !held.permissionId)
      throw new AccessError('not_found', 'no read waiting for you has that ID');
    if (held.review !== 'pending')
      throw new AccessError('review_already_decided', `this read is ${held.review}`);
    if (held.expiresAt <= this.clock.now())
      throw new AccessError('review_expired', 'this read lapsed');
    const permission = await store.get(held.permissionId);
    if (!permission || statusOf(permission, this.clock.now()) !== 'approved')
      throw new AccessError('review_expired', 'the permission for this read ended');
    return { execution: held, permission };
  }

  /**
   * A read held for this person to check, with what the holder's assistant
   * would get: the read again by ID, as it will be released.
   */
  async readReview(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
  ): Promise<{ execution: Execution; permission: Permission; result: RunResult }> {
    const held = await this.heldFor(reviewerId, executionId);
    try {
      if (held.execution.attachment) {
        // An `attachment_download` review shows the file's listing, read again.
        const { file, parent } = await this.heldFile(held.execution, held.permission);
        return {
          ...held,
          result: {
            accounts: [file.account],
            skipped: [],
            output: {
              records: [
                {
                  attachments: [
                    { filename: file.filename, media_type: file.mimeType, size_bytes: file.size },
                  ],
                },
              ],
              next_cursor: null,
            },
            execution: { id: held.execution.id, expiresAt: parent.expiresAt, details: null },
          },
        };
      }
      return {
        ...held,
        result: await this.options.access.recall(
          keptGrant(held.execution, held.permission)!,
          held.execution,
        ),
      };
    } catch (error) {
      if (error instanceof AccessError && error.reason === 'result_expired')
        throw new AccessError('review_expired', 'this read lapsed');
      throw error;
    }
  }

  /**
   * The file of an attachment held for this person to check, read again and
   * checked against the bytes held (`GET /v1/reviews/{review_id}/attachment`).
   */
  async reviewAttachment(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
  ): Promise<{ filename: string; mimeType: string; content: Uint8Array<ArrayBuffer> }> {
    // Any review of theirs that is not an attachment waiting has none to open.
    const row = await this.options.executions?.get(executionId);
    // No read has it: the same ID, asked as a held write's.
    if (!row)
      await this.writeReview(reviewerId, executionId as Id<'execution' | 'action'> as Id<'action'>);
    else if (row.reviewerId !== reviewerId)
      throw new AccessError('not_found', 'no read waiting for you has that ID');
    if (row?.review !== 'pending' || !row.attachment)
      throw new AccessError('review_unavailable', 'this review is not an attachment waiting');
    const { execution, permission } = await this.heldFor(reviewerId, executionId);
    const { file } = await this.heldFile(execution, permission);
    await this.options.access.events.read(execution, 'attachment_previewed', { actor: reviewerId });
    return file;
  }

  /** A held attachment's file, read from the record of the read it came from. */
  private async heldFile(
    held: Execution,
    permission: Permission,
  ): Promise<{ file: AttachmentFile; parent: Execution }> {
    const parent = held.parentId ? await this.options.executions!.get(held.parentId) : null;
    if (!parent?.kept || parent.expiresAt <= this.clock.now())
      throw new AccessError('review_expired', 'this read lapsed');
    // Read again under the permission the held attachment waits on.
    const file = await this.downloads.readFile(
      keptGrant(parent, permission)!,
      parent,
      held.recordIndex!,
      held.attachment!.index,
      { userId: held.holderId, clientId: held.clientId },
      {},
    );
    if ((await sha256(file.content)) !== held.attachment!.sha256)
      throw new AccessError('review_content_changed', 'the attachment changed since it was held');
    return { file, parent };
  }

  /**
   * Whoever checks a held read confirms or refuses it; the holder's assistant
   * gets it on its next call. A holder's yes on a read the owner also checks
   * passes it to the owner (`confirmed`), still pending.
   */
  async decideRead(
    reviewerId: Id<'user'>,
    executionId: Id<'execution'>,
    approve: boolean,
  ): Promise<Execution> {
    const { execution, permission } = await this.heldFor(reviewerId, executionId);
    // The assistant is authorized again: not one the holder since disconnected or blocked.
    const gate = await this.gate.assistantOn(
      permission,
      { userId: execution.holderId, clientId: execution.clientId },
      undefined,
      execution.kept?.input,
    );
    if ('refused' in gate)
      throw new AccessError(gate.refused, 'the holder no longer lets this assistant use it');
    const decided = await this.options.executions!.decide(
      executionId,
      reviewerId,
      approve,
      this.clock.now(),
    );
    if (!decided) throw new AccessError('review_already_decided', 'this read was already decided');
    const action = !approve ? 'rejected' : decided.review === 'pending' ? 'confirmed' : 'approved';
    await this.options.access.events.read(decided, action, { actor: reviewerId });
    // Only now is it a use: a read refused, or still waiting on the owner, was never shared (D255).
    if (action === 'approved') await this.options.access.logApproved(decided);
    return decided;
  }
}
