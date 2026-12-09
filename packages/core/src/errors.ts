import type { ConnectorCode, ConnectorErrorReason, DeclaredRefusal } from '@embassys/connector-sdk';

export type AccessErrorReason =
  | ConnectorErrorReason
  /** A connector's own refusal (`ConnectorError` `refused`), by its code, such as `notion.workspace_not_shared`. */
  | ConnectorCode
  /**
   * A refusal a connector declared for the owner's choices, with the code the
   * apps know: an ID it does not take (`BindingOption.invalid`, such as
   * `calendar_invalid`), or more than the one account an approval may cover
   * (`Approval.oneAccount`, such as `one_location_device`).
   */
  | DeclaredRefusal
  /** No active connection serves the capability. */
  | 'not_connected'
  /** The account is locked (D200) and the call carries no key that opens it. */
  | 'account_locked'
  /** Locking accounts needs a secret set up first (D200). */
  | 'root_missing'
  /** A device's approval does not verify with the owner's root (D202). */
  | 'approval_signature_invalid'
  /**
   * The access log or audit trail could not record the call, and the
   * deployment refuses what it cannot record (`auditFailClosed`).
   */
  | 'audit_unavailable'
  /** The owner has several accounts for this and the call must name one. */
  | 'account_required'
  /** The named account is not one of the owner's accounts for this. */
  | 'unknown_account'
  /** The named account is the owner's, but the permission does not cover it. */
  | 'account_not_granted'
  /** Nobody on this server has that email address or username. */
  | 'target_not_found'
  /** The `request_id` names another person's or another capability's request. */
  | 'request_mismatch'
  /** No request or permission with that ID belongs to the caller. */
  | 'not_found'
  /** The holder already has as many waiting requests as allowed. */
  | 'too_many_pending_requests'
  /** The owner already confirmed or refused that write. */
  | 'review_already_decided'
  /** Nobody confirmed that write in time, or its permission ended. */
  | 'review_expired'
  /** The review is not an attachment waiting to be checked. */
  | 'review_unavailable'
  /** The end the holder asked for has passed already. */
  | 'expires_at_invalid'
  /** No permission of the caller's has that ID; a request is not one. */
  | 'grant_not_found'
  /** The permission to revoke already ended. */
  | 'grant_expired'
  /** A permission for one exact write was used: it ran, or failed, once. */
  | 'action_permission_consumed'
  /** Running the write on approval was asked for where a check comes first, or for a read. */
  | 'immediate_action_not_approved'
  /** Running the write on approval needs one account to run it on. */
  | 'immediate_action_one_account'
  /** Only the holder of someone else's live permission with an end, not a write, may ask for longer. */
  | 'grant_not_extendable'
  /** The holder already asked for longer, and that request waits. */
  | 'extension_pending'
  /** An approval choice the request cannot take (no accounts, a date in the past). */
  | 'invalid_decision'
  | 'unknown_capability'
  /** The connect flow's state is unknown, expired or someone else's. */
  | 'invalid_state'
  /** The owner did not grant what the connector needs. */
  | 'consent_incomplete'
  /** A kept read is gone: it is kept only 10 minutes (D29). */
  | 'result_expired'
  /** A kept read or an opened record reads differently now, so it is not released. */
  | 'review_content_changed'
  /** No read of the caller's assistant has that `execution_id`. */
  | 'execution_not_found'
  /** The read's records have no more to open. */
  | 'details_not_shared'
  /** The owner's device has not answered yet; `handle` follows it (D19). */
  | 'device_waiting'
  /** The holder blocked this assistant on the permission, or kept it off the read's accounts. */
  | 'assistant_blocked'
  /** On their own data, the person Blocked this assistant on every account it would use (D187). */
  | 'own_agent_blocked'
  /** The holder disconnected this assistant. */
  | 'credential_inactive'
  /** The read is no longer kept, so its records cannot be opened. */
  | 'result_unavailable'
  /** The read has no record at that index. */
  | 'record_not_found'
  /** The record named to open (`read_doc`'s `document`) is not among those the read lists. */
  | 'not_listed'
  /** The permission does not let the holder download attachments, or the records have none. */
  | 'attachment_downloads_not_shared'
  /** The record has no attachment at that index. */
  | 'attachment_not_found'
  /** The attachment is larger than a download hands over. */
  | 'attachment_too_large'
  /** The attachment is larger than an inline MCP download hands over. */
  | 'download_too_large'
  /** A download link is older than a minute, or no longer allowed. */
  | 'download_expired'
  /** A download link that is not one this server made. */
  | 'download_invalid'
  /** An upload token that is not one this server made or does not match the upload ID. */
  | 'upload_invalid'
  /** An upload slot or token expired before its bytes were uploaded or sent. */
  | 'upload_expired'
  /** No staged upload of this assistant's has that ID. */
  | 'upload_not_found'
  /** The upload slot was created but no bytes have been uploaded to it yet. */
  | 'upload_incomplete'
  /** The upload slot already received its bytes (single-use). */
  | 'upload_already_completed'
  /** The uploaded file is already attached to a different write. */
  | 'upload_already_used'
  /** An empty upload body (0 bytes). */
  | 'upload_empty'
  /** The uploaded bytes exceed the declared or allowed attachment size limit. */
  | 'upload_too_large'
  /** The user already has too many open unattached uploads. */
  | 'upload_limit_exceeded'
  /** Staged attachment uploads are not enabled on this server. */
  | 'attachments_not_supported'
  /** The admin or an operator turned this kind of data off on the server (D43, D77), suffixed with its slug. */
  | `integration_disabled:${string}`
  /** An approval without every choice the owner must make (`Capability.bindings`), or with others. */
  | 'owner_binding_required'
  /** `account_bindings` names an account the approval does not cover. */
  | 'account_bindings_invalid'
  /** A page cursor that is malformed, edited, not this server's or expired. */
  | 'cursor_invalid'
  /** Share links: what a link cannot read, such as a write or a location. */
  | 'template_not_shareable'
  /** A share link without a duration. */
  | 'expiry_required'
  /** A share link longer than the server allows. */
  | 'expiry_too_long'
  /** A number of uses that is not a whole number from 1 up. */
  | 'max_uses_invalid'
  /** The account named is not the owner's, or cannot serve this. */
  | 'connector_not_found'
  /** An approval that names no account, or names them two ways at once. */
  | 'account_choice_required'
  /** An approval that leaves inputs for the requester to choose later; an approval is exact. */
  | 'exact_inputs_required'
  /** An approval without the one check the owner must choose (`before_release` or `before_mutation`). */
  | 'guardrail_choice_required'
  /** Checking each result first, on accounts that cannot hold a result for the owner. */
  | 'review_not_available'
  /** The account named must be connected again first. */
  | 'connector_reauth_required'
  /** A link's time range without a start or an end. */
  | 'window_required'
  /** A link's time range longer than one read. */
  | 'window_too_long'
  /** The owner has as many live links as allowed. */
  | 'too_many_active_links'
  /** None of the owner's links has that ID. */
  | 'share_link_not_found'
  /** No link has that token. */
  | 'link_not_found'
  /** The link was revoked. */
  | 'grant_revoked'
  /** The link has not started yet. */
  | 'grant_not_yet_valid'
  /** The link's uses are spent. */
  | 'link_exhausted'
  /** A page size outside 1 to 100. */
  | 'page_size_invalid'
  /** A cursor for a read that has one page. */
  | 'pagination_not_supported'
  /** Not a share link of this server's. */
  | 'share_link_invalid'
  /** None of the caller's saved links has that ID. */
  | 'saved_link_not_found'
  /** A saved link used for another capability than its own. */
  | 'share_link_template_mismatch'
  /** A saved link read with other inputs than its own. */
  | 'share_link_input_mismatch'
  /** A target that names a person and a saved link, or several saved links. */
  | 'target_ambiguous'
  /** A share link used to write, or with an account or a request to follow. */
  | 'share_link_read_only'
  /** A page cursor issued for another grant, caller, query or accounts, suffixed with which. */
  | `cursor_mismatch:${'grant' | 'credential' | 'query' | 'binding'}`;

/** One account (and optional sub-destination, such as a calendar) a write can target. */
export interface AccountChoice {
  account_id: string;
  account: string;
  /** Sub-destination provider ID (e.g. `primary` or a calendar ID), when applicable. */
  destination_id?: string | undefined;
  /** Human-readable sub-destination name (e.g. `Work` or `Family`). */
  destination?: string | undefined;
  /** Tool input field name for the sub-destination (e.g. `calendar`). */
  destination_field?: string | undefined;
  /** Plain singular noun for the sub-destination (e.g. `calendar`). */
  destination_noun?: string | undefined;
  /** Whether this is the account's primary/default destination. */
  primary?: boolean | undefined;
}

/** A refusal or failure with a reason safe to show the owner or an assistant. */
export class AccessError extends Error {
  readonly reason: AccessErrorReason;
  readonly detail: string | undefined;
  /** Seconds to wait before trying again, for `rate_limited`. */
  readonly retryAfter: number | undefined;
  /** For `device_waiting`: what follows the ask, as the call's `request_id`. */
  readonly handle: string | undefined;
  /** For `account_required` and `account_not_granted`: the accounts (or destinations) to name one of. */
  readonly accounts: AccountChoice[] | undefined;

  constructor(
    reason: AccessErrorReason,
    detail?: string,
    options: {
      retryAfter?: number | undefined;
      handle?: string | undefined;
      accounts?: AccountChoice[] | undefined;
    } = {},
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'AccessError';
    this.reason = reason;
    this.detail = detail;
    this.retryAfter = options.retryAfter;
    this.handle = options.handle;
    this.accounts = options.accounts;
  }
}
