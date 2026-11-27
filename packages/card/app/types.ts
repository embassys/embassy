// Shapes the card reads from tool results. Everything else stays protocol data.
export type Person = { handle?: string; display_name?: string };

export type Attachment = { filename?: string; media_type?: string; size_bytes?: number | null };
export type EventTime =
  | { kind: "timed"; start: string; end: string; timezone?: string }
  | { kind: "all_day"; start_date: string; end_date: string; timezone?: string };

// A shared record. Provider values are untrusted text and render as text nodes.
export type SharedRecord = {
  from?: string; to?: string[]; cc?: string[]; subject?: string; received_at?: string;
  snippet?: string; body_text?: string; body_html?: string; attachments?: Attachment[];
  title?: string; status?: string; time?: EventTime; location?: string; description?: string;
  attendees?: string[]; meeting_url?: string;
  detailExecution?: string; detailIndex?: number;
  // The server's flattened copy of this record, which is all the model may
  // see. Present when the record itself came from the result's _meta.
  plain?: SharedRecord;
  [key: string]: unknown;
};

export type ResultData = {
  records?: SharedRecord[]; busy?: { start: string; end: string }[]; next_cursor?: string | null;
  // The event or email a completed action wrote, from the result's _meta.
  // The card's own field: the model's copy of an action is only its receipt.
  written?: SharedRecord;
  status?: string; grants?: AccessEntry[]; saved_links?: AccessEntry[]; presented_link?: AccessEntry | null;
  role?: string; grant_id?: string; [key: string]: unknown;
};

// Null valid_until on a permission means it has no end date. A link always
// has expires_at. Purpose may be null.
export type AccessEntry = {
  nickname?: string | null; owner?: Person; requester?: Person; template_name?: string | null; template?: string | null;
  status?: string; usable_by_this_agent?: boolean; valid_until?: string | null; expires_at?: string | null;
  remaining_uses?: number | null; purpose?: string | null; [key: string]: unknown;
};

export type View = {
  kind?: string; renderer?: string; window?: { start: string; end: string } | null; attachment_downloads?: boolean;
  previous_cursor?: string;
  download_url?: string; record_details?: { index: number; state: string }[];
  // Google Docs: one per document shown (a listing's entries, or the one
  // document opened or written), true where its link opens for the person
  // using the assistant. Absent or false: Google would ask them to request access.
  can_open?: boolean[];
};

export type StatusValue = {
  status: string; stage?: string; terminal?: boolean; request_id?: string; execution_id?: string;
  review_id?: string; expires_at?: string | null; owner?: Person; access_until?: string | null; access_once?: boolean; template?: string;
  last_known_status?: string; view?: View; data?: ResultData; download_url?: string; code?: string;
  grants?: AccessEntry[]; grant_id?: string | null; [key: string]: unknown;
  // resume_request names the saved request (generic tools). An action tool
  // (read_email, send_email, ...) names itself and the call's own arguments:
  // calling it again follows the same request and never asks twice.
  continuation?: Continuation;
  request_expires_at?: string | null;
  // Present only as "you": the user set this assistant to Ask me on the
  // permission, so they confirm each use (since 2026-10-13). Absent when the
  // owner checks.
  checked_by?: string;
  // Where the user confirms that use (with checked_by "you"), and the
  // permission's page in Embassys (on assistant_blocked): absolute app URLs.
  review_url?: string | null;
  permission_url?: string | null;
};

export type Continuation = { tool: string; arguments: Record<string, unknown> };

export type DetailValue = { status: string; record?: SharedRecord; execution_id?: string; expires_at?: string | null; code?: string; download_url?: string; [key: string]: unknown };
export type ToolResult = {
  isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[];
  _meta?: Record<string, unknown>;
};
