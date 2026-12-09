/**
 * Attachments of kept records (`get_attachment_download`), handed over only
 * under a permission the owner let download them, read again from the
 * record's account by its kept ID, checked against its listing, and given as
 * a sealed link that works for a minute.
 */
import { unlockOf } from '../account-locks.ts';
import { MAX_ATTACHMENT_BYTES } from '@embassys/connector-sdk';
import { idOf, type Execution, type Id } from '@embassys/storage';
import type { KeptRef } from '../access.ts';
import { AccessError } from '../errors.ts';
import { downloadClaim, SEALED, type DownloadClaim } from '../sealed.ts';
import type { Box } from '../vault.ts';
import type { Authorized } from '../grant.ts';
import type { KeptReads } from './kept-reads.ts';
import { downloadsShared } from './policy/terms.ts';
import { sha256, type Clock } from './shared.ts';
import {
  DOWNLOAD_MS,
  type AttachmentOutcome,
  type Caller,
  type Person,
  type PermissionsOptions,
} from './types.ts';

type Needs = Pick<PermissionsOptions, 'store' | 'executions' | 'access'>;

/** One attachment, read with its record. */
export interface AttachmentFile {
  filename: string;
  mimeType: string;
  size: number;
  account: { id: Id<'connection'>; connector: string; label: string };
  content: Uint8Array<ArrayBuffer>;
}

export class Downloads {
  private readonly options: Needs;
  private readonly kept: KeptReads;
  private readonly clock: Clock;
  /** Download links, sealed so only this server reads or makes one. */
  private readonly links: Box<DownloadClaim, void>;

  constructor(options: Needs & Pick<PermissionsOptions, 'vault'>, kept: KeptReads, clock: Clock) {
    this.options = options;
    this.kept = kept;
    this.clock = clock;
    this.links = options.vault.box(SEALED.attachmentDownload, downloadClaim);
  }

  /**
   * One attachment of a record in a read the caller's assistant got
   * (`get_attachment_download`): only under a
   * permission the owner let download attachments (`attachment_downloads`),
   * read again from the record's account by its kept ID, and only while the
   * record is still the one listed. Returns its metadata and a token for a
   * download link that works for a minute; the file is read again then.
   */
  async attachment(
    caller: Caller,
    executionId: Id<'execution'>,
    recordIndex: number,
    attachmentIndex: number,
    options: { signal?: AbortSignal | undefined; traceId?: string | undefined } = {},
  ): Promise<AttachmentOutcome> {
    const { read, owner, capability, permission, inactive, refused, checks, grant } =
      await this.kept.keptRead(caller, executionId, { file: true });
    if (!capability.keep?.files || !capability.keep.details)
      throw new AccessError('attachment_downloads_not_shared', capability.id);
    if (refused) {
      if (refused.reason === 'assistant_blocked')
        return { status: 'assistant_blocked', owner, request: refused.request };
      if (refused.reason === 'own_agent_blocked')
        return {
          status: 'assistant_blocked',
          owner,
          request: refused.request,
          own: refused.own ?? { blocked: [] },
        };
      throw new AccessError(refused.reason, 'the holder disconnected this assistant');
    }
    if (inactive) return { status: 'permission_inactive', owner, request: inactive };
    if (permission && !downloadsShared(this.options.access.parts(capability.id), permission))
      throw new AccessError(
        'attachment_downloads_not_shared',
        'the permission does not include them',
      );
    // One held for someone to check answers
    // as it stands, asking again never holds it twice, and a new one is held
    // when the holder (Ask me) or the owner checks each result (D38).
    const held = await this.options.executions?.heldAttachment(
      read.id,
      recordIndex,
      attachmentIndex,
    );
    // One that expired when the permission came to share less is never handed over.
    if (held?.review === 'expired')
      throw new AccessError('result_expired', 'the permission changed while it waited');
    if (held && held.review !== 'approved') return this.heldAttachment(held, owner, false);
    const file = await this.readFile(grant!, read, recordIndex, attachmentIndex, caller, options);
    const digest = await sha256(file.content);
    if (held && digest !== held.attachment!.sha256)
      throw new AccessError(
        'review_content_changed',
        'the attachment changed since it was checked',
      );
    if (!held && checks) {
      const { row, id, listed } = await this.options.access.record(read, recordIndex);
      const { execution, created } = await this.options.executions!.create(
        {
          ownerId: read.ownerId,
          holderId: read.holderId,
          clientId: read.clientId,
          permissionId: read.permissionId,
          capability: read.capability,
          fingerprint: read.fingerprint,
          parentId: read.id,
          recordIndex,
          kept: {
            input: read.kept!.input,
            parts: [
              {
                connectionId: row.id,
                ids: [id],
                full: [],
                details: [listed],
                cursor: null,
                digest: listed ?? '',
              },
            ],
            skipped: [],
            order: [[0, 0]],
          },
          expiresAt: read.expiresAt,
          review: 'pending',
          reviewerId: checks.reviewerId,
          thenOwner: checks.thenOwner,
          attachment: { index: attachmentIndex, sha256: digest },
          ...(read.purpose ? { purpose: read.purpose } : {}),
        },
        this.clock.now(),
      );
      if (created)
        await this.options.access.events.read(execution, 'held', {
          traceId: options.traceId ?? null,
          after: { record_index: recordIndex, attachment_index: attachmentIndex },
        });
      return this.heldAttachment(execution, owner, created);
    }
    const now = this.clock.now();
    const until = Math.min(now.getTime() + DOWNLOAD_MS, read.expiresAt.getTime());
    return {
      status: 'succeeded',
      owner,
      capability: capability.id,
      executionId: read.id,
      file: {
        filename: file.filename,
        mediaType: file.mimeType,
        sizeBytes: file.size,
        sha256: digest,
      },
      token: await this.links.seal({
        execution: read.id,
        record: recordIndex,
        attachment: attachmentIndex,
        holder: caller.userId,
        client: caller.clientId,
        // The assistant's key goes with its link, as it went with its call (D200).
        ...(caller.agentKey ? { agent: caller.agentKey } : {}),
        sha256: digest,
        issued: now.getTime(),
      }),
      expiresAt: new Date(until),
    };
  }

  /** A held attachment as `get_attachment_download` answers while it waits or once refused. */
  private async heldAttachment(
    held: Execution,
    owner: Person,
    created: boolean,
  ): Promise<AttachmentOutcome> {
    const request = (await this.options.store.get(held.permissionId!))!;
    const execution: KeptRef = { id: held.id, expiresAt: held.expiresAt, details: null };
    const checkedBy = held.reviewerId === held.holderId ? 'holder' : 'owner';
    return held.review === 'rejected'
      ? { status: 'rejected', owner, request, execution, checkedBy }
      : { status: 'pending_review', owner, request, execution, created, checkedBy };
  }

  /**
   * The file a download link names, read again from the provider and checked
   * as when the link was made: the same holder's assistant, a permission that
   * still lets them download attachments, the read still kept, and the same
   * bytes. A link works for a minute. When `options.caller` is given (as from
   * `download_attachment` or an authenticated `io.modelcontextprotocol/files`
   * fetch), the token must also belong to that user and assistant.
   */
  async download(
    executionId: Id<'execution'>,
    token: string,
    options: {
      signal?: AbortSignal | undefined;
      caller?: { userId: Id<'user'>; clientId: string } | undefined;
      maxBytes?: number | undefined;
    } = {},
  ): Promise<{
    filename: string;
    mimeType: string;
    content: Uint8Array<ArrayBuffer>;
    sha256: string;
  }> {
    let claim: DownloadClaim;
    try {
      claim = await this.links.open(token);
    } catch {
      throw new AccessError('download_invalid', 'not a download link this server made');
    }
    if (claim.execution !== executionId)
      throw new AccessError('download_invalid', 'not a download link this server made');
    if (
      options.caller &&
      (claim.holder !== options.caller.userId || claim.client !== options.caller.clientId)
    )
      throw new AccessError('download_invalid', 'download token does not belong to this caller');
    if (this.clock.now().getTime() - claim.issued > DOWNLOAD_MS)
      throw new AccessError('download_expired', 'download links work for a minute');
    // The link's claim was sealed here, so its IDs are the ones it was made with.
    const caller = {
      userId: idOf('user', claim.holder),
      clientId: claim.client,
      agentKey: claim.agent ?? null,
    };
    const { read, capability, permission, inactive, refused, grant } = await this.kept.keptRead(
      caller,
      executionId,
    );
    if (refused) throw new AccessError(refused.reason, 'the holder no longer lets this assistant');
    if (inactive || !capability.keep?.files)
      throw new AccessError('download_expired', 'the permission no longer covers it');
    if (permission && !downloadsShared(this.options.access.parts(capability.id), permission))
      throw new AccessError(
        'attachment_downloads_not_shared',
        'the permission does not include them',
      );
    const file = await this.readFile(
      grant!,
      read,
      claim.record,
      claim.attachment,
      caller,
      options,
      true,
    );
    if ((await sha256(file.content)) !== claim.sha256)
      throw new AccessError('review_content_changed', 'the attachment changed since it was read');
    // An attachment has no execution row of its own (D38), so the event names
    // the read and the attachment in it.
    await this.options.access.events.read(read, 'attachment_downloaded', {
      actor: claim.holder,
      after: { record_index: claim.record, attachment_index: claim.attachment },
    });
    return { ...file, sha256: claim.sha256 };
  }

  /**
   * One attachment of a kept record, read with the record in one call and
   * checked against its listing. The access log has it as a read of the
   * record when the link is made, and as a `download` of the
   * `attachment`, with the file's size, when the file is handed over.
   */
  async readFile(
    grant: Authorized,
    read: Execution,
    recordIndex: number,
    attachmentIndex: number,
    caller: Caller,
    options: {
      signal?: AbortSignal | undefined;
      traceId?: string | undefined;
      maxBytes?: number | undefined;
    },
    download = false,
  ): Promise<AttachmentFile> {
    const { access } = this.options;
    let content: Uint8Array<ArrayBuffer> | undefined;
    const { value, account } = await access.onRecord(
      grant,
      read,
      recordIndex,
      {
        actor: caller.clientId,
        traceId: options.traceId,
        signal: options.signal,
        unlock: unlockOf(caller),
      },
      // The account's own connector reads its attachment: Gmail's and Outlook's differ.
      async (context, id, input, capability) => {
        const files = capability.keep?.files;
        if (!files) throw new AccessError('attachment_not_found', 'this record has no attachments');
        const { record, file } = await files.read(context, input, id, attachmentIndex);
        if (!(await access.matches(read, recordIndex, record)))
          throw new AccessError('review_content_changed', 'the record changed since it was read');
        if (!file)
          throw new AccessError(
            'attachment_not_found',
            `the record has no attachment ${attachmentIndex}`,
          );
        if (file.size > MAX_ATTACHMENT_BYTES)
          throw new AccessError(
            'attachment_too_large',
            'attachments of up to 10 MiB are downloaded',
          );
        if (options.maxBytes !== undefined && file.size > options.maxBytes)
          throw new AccessError(
            'download_too_large',
            `attachments over ${options.maxBytes} bytes cannot be returned inline`,
          );
        content = await file.content();
        if (options.maxBytes !== undefined && content.byteLength > options.maxBytes)
          throw new AccessError(
            'download_too_large',
            `attachments over ${options.maxBytes} bytes cannot be returned inline`,
          );
        // What the access log measures: the file's size, not its bytes.
        return { filename: file.filename, mimeType: file.mimeType, size: file.size };
      },
      // The access log counts the bytes handed over.
      download ? () => ({ fields: ['attachment'], bytes: content!.byteLength }) : undefined,
    );
    return { ...value, account, content: content! };
  }
}
