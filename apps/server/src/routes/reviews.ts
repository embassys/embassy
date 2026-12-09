/**
 * The client API's reviews (`/v1/reviews`), in its shapes, so the web and
 * phone apps can confirm writes on this server: the owner's checks on writes and
 * reads held for them, and the holder's own Ask me confirmations of their
 * assistant's writes and reads (`yours`). And the attachment download
 * (`get_attachment_download`'s `download_url`).
 */
import type { PreviewLine } from '@embassys/connector-sdk';
import { AccessError, requestInput, toolFor, type Person } from '@embassys/core';
import { parseId, type Action, type Execution, type Id, type Permission } from '@embassys/storage';
import * as z from 'zod';
import { ApiError, apiError, decodeCursor, encodeCursor, pageHeaders, pageLimit } from '../api.ts';
import { assistantMaker } from '../assistant-maker.ts';
import { termsInput } from '../client-contract.ts';
import { assistantsOf } from '../credentials.ts';
import { isOff, parseBody, refusals, type Refusals } from '../errors.ts';
import { messageOf } from '../log.ts';
import { userOf } from '../principal.ts';
import type { RouteModule, Services } from '../services.ts';

/** A review's refusals as the client API's review routes answer them. */
const REVIEW_REFUSALS: Refusals = ({ reason }) => {
  if (reason === 'not_found')
    return { status: 404, reason: 'review_not_found', message: 'review_not_found' };
  if (reason === 'attachment_not_found')
    return { status: 404, reason: 'attachment_not_found', message: 'attachment_not_found' };
  if (
    reason === 'review_already_decided' ||
    reason === 'review_expired' ||
    reason === 'upload_expired' ||
    reason === 'review_content_changed'
  )
    return { status: 409, message: reason };
  if (
    reason === 'account_choice_required' ||
    reason === 'account_not_granted' ||
    reason === 'unknown_account' ||
    reason === 'invalid_input'
  )
    return { status: 422, message: reason };
  // A review authorizes the assistant again, and refuses as the policy does.
  if (
    reason === 'assistant_blocked' ||
    reason === 'own_agent_blocked' ||
    reason === 'credential_inactive'
  )
    return { status: 403 };
  return { status: isOff(reason) ? 503 : 409 };
};

/** Staged attachment upload refusals for `PUT /v1/attachment-upload/:id` (D271). */
const UPLOAD_REFUSALS: Refusals = ({ reason }) => {
  if (
    reason === 'upload_invalid' ||
    reason === 'upload_expired' ||
    reason === 'credential_inactive'
  )
    return { status: 403 };
  if (reason === 'upload_not_found') return { status: 404 };
  if (reason === 'upload_already_completed') return { status: 409 };
  if (reason === 'upload_too_large') return { status: 413 };
  if (reason === 'attachments_not_supported') return { status: 503 };
  return { status: 400 };
};

/** An attachment download's refusals: a link that is not good any more is forbidden. */
const FORBIDDEN = new Set([
  'download_invalid',
  'download_expired',
  'attachment_downloads_not_shared',
  'execution_not_found',
  'assistant_blocked',
  'own_agent_blocked',
  'credential_inactive',
]);
const DOWNLOAD_REFUSALS: Refusals = ({ reason }) => ({
  status: FORBIDDEN.has(reason) ? 403 : isOff(reason) ? 503 : 409,
});

const reviewDecision = z.strictObject({
  approve: z.boolean(),
  account: z.string().trim().min(1).max(320).optional(),
  destination: z.string().trim().min(1).max(512).optional(),
});

/** An attachment handed over as a file to save, never shown. */
export function fileResponse(file: {
  filename: string;
  content: Uint8Array<ArrayBuffer>;
}): Response {
  const name =
    (file.filename.replace(/\\/g, '/').split('/').pop() ?? '')
      .replace(/\p{Cc}/gu, '')
      .slice(0, 200) || 'attachment';
  return new Response(file.content, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
    },
  });
}

/** What a held write would do, in the connector's words or as its inputs. */
function previewOf(
  { access, log }: Services,
  capability: string,
  input: Record<string, unknown>,
): PreviewLine[] {
  try {
    const preview = access.capability(capability).approval.preview;
    if (preview) return preview(input);
  } catch (error) {
    log.error('write_preview.failed', { capability, message: messageOf(error) });
  }
  return Object.entries(input)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value]) => ({
      label,
      value: typeof value === 'string' ? value : JSON.stringify(value),
    }));
}

/**
 * A held read's content as the apps show it, Envoy's envelope: the
 * capability's records as `records`, the next page's cursor and the untrusted
 * label, and nothing of the read's own fields (its range, the account notes).
 * The output itself names its records by the capability (`events`), and the
 * apps read only `records`; given the whole output they showed it as one record.
 */
function reviewContent(
  { access }: Services,
  capability: string,
  output: unknown,
): Record<string, unknown> {
  const produced = (output ?? {}) as Record<string, unknown>;
  const list = access.capability(capability).list;
  if (!list) return produced;
  const records = produced[list.records];
  return {
    records: Array.isArray(records) ? records : [],
    ...(list.cursor ? { next_cursor: produced[list.cursor.output] ?? null } : {}),
    ...('untrusted_content' in produced
      ? { untrusted_content: produced.untrusted_content, warning: produced.warning }
      : {}),
  };
}

const brief = (person: Person | null) =>
  person ? { id: person.id, handle: person.username, display_name: person.name || null } : null;

/** The account a held write names, else the one its permission covers, and its connector. */
async function reviewAccount(
  { connections, contract }: Services,
  ownerId: Id<'user'>,
  permission: Permission,
  named: string | null,
): Promise<{ account: string | null; connector: string | null }> {
  const covered = (await connections.list(ownerId)).filter((a) =>
    permission.connectionIds.includes(a.id),
  );
  const match = named
    ? covered.find((a) => a.id === named || a.label.toLowerCase() === named.toLowerCase())
    : covered.length === 1
      ? covered[0]
      : undefined;
  return {
    account: match?.label ?? named,
    connector: contract.namesIn(
      permission.capability,
      match?.connector ?? covered[0]?.connector,
      termsInput(permission.terms),
    ).connectorSlug,
  };
}

/** What a review shows of where it runs: the owner's account for the owner only. */
async function reviewWhere(
  s: Services,
  viewerId: Id<'user'>,
  permission: Permission,
  named: string | null,
): Promise<{ account: string | null; connector: string | null }> {
  if (permission.ownerId === viewerId) return reviewAccount(s, viewerId, permission, named);
  const names = s.contract.namesIn(permission.capability, null, termsInput(permission.terms));
  return { account: null, connector: names.connectorSlug };
}

/** The holder's assistants' credential ids by OAuth client, looked up once per answer. */
function credentialIds({ auth, storage }: Services, userId: Id<'user'>) {
  let found: Promise<Map<string, string>> | null = null;
  return async (clientId: string | null) => {
    if (!clientId) return null;
    // Each registration of an agent, as the agent is listed now (D239).
    found ??= assistantsOf(auth, storage, userId).then(
      (list) => new Map(list.flatMap((a) => a.clientIds.map((id) => [id, a.credentialId]))),
    );
    return (await found).get(clientId) ?? null;
  };
}

/** A review is a read or a write held for someone to check, by one ID. */
type ReviewId = Id<'execution' | 'action'>;

/** A review's ID in the address; one that cannot be one names no review (a 404). */
function reviewId(raw: string): ReviewId {
  const id = parseId(['execution', 'action'], raw);
  if (!id) throw new AccessError('not_found', 'no review waiting for you has that ID');
  return id;
}

/** Whether a review is a read held for someone to check, rather than a write. */
async function heldRead({ storage }: Services, userId: Id<'user'>, id: ReviewId) {
  // Only a read of theirs (D116): one they own, hold or check.
  const execution = await storage.as(userId).executions.get(id as Id<'execution'>);
  return execution !== null && execution.review !== null;
}

export const reviewRoutes: RouteModule = (app, s) => {
  const { permissions, contract, storage } = s;

  // The link keeps its token in the fragment, which this page posts, so it
  // stays out of URLs and access logs. The file is read again and checked
  // then, for a minute after the link was made.
  app.get('/v1/attachment-download', (c) => {
    const nonce = crypto.randomUUID().replace(/-/g, '');
    return c.html(
      '<!doctype html><meta name="viewport" content="width=device-width">' +
        '<title>Download attachment</title>' +
        '<p id="status">Preparing your download…</p>' +
        '<form method="post" id="download"><input type="hidden" name="token" id="token"></form>' +
        `<script nonce="${nonce}">` +
        'const parts=location.hash.slice(1).split("/");' +
        'history.replaceState(null,"",location.pathname);' +
        'if(parts.length===2&&/^[0-9a-f-]{36}$/.test(parts[0])&&parts[1].length<65536){' +
        'document.getElementById("download").action="/v1/attachment-download/"+parts[0];' +
        'document.getElementById("token").value=parts[1];' +
        'document.getElementById("download").submit();' +
        'document.getElementById("status").textContent="Your download has started.";' +
        '}else{document.getElementById("status").textContent="Ask for a new download link.";}' +
        '</script>',
      200,
      {
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          `default-src 'none'; script-src 'nonce-${nonce}'; ` +
          "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    );
  });

  app.post('/v1/attachment-download/:id', refusals(DOWNLOAD_REFUSALS), async (c) => {
    const short = Number(c.req.header('content-length') ?? 0) <= 65536;
    const body = short ? await c.req.raw.text().catch(() => '') : '';
    const token = body.length <= 65536 ? new URLSearchParams(body).get('token') : null;
    const id = parseId('execution', c.req.param('id'));
    if (!token || !id) return apiError(c, 403, 'download_invalid');
    return fileResponse(await permissions.download(id, token, { signal: c.req.raw.signal }));
  });

  // Programmatic attachment download (D282): authenticated by the 60-second
  // vault-sealed token in `X-Download-Token` (never query strings or cookies),
  // matching `PUT /v1/attachment-upload/:id`. When an `io.modelcontextprotocol/files`
  // host also sends its MCP OAuth `Authorization: Bearer` header (`credentials: "include"`),
  // the bearer token is verified and bound to the download claim's caller.
  app.get('/v1/attachment-download/:id', refusals(DOWNLOAD_REFUSALS), async (c) => {
    const token = c.req.header('x-download-token')?.trim() ?? '';
    const id = parseId('execution', c.req.param('id'));
    if (!token || !id) return apiError(c, 403, 'download_invalid');
    if (c.req.header('authorization')) {
      return s.mcpAuth.protect(async (_request, principal) => {
        if (principal.disconnected)
          throw new AccessError('credential_inactive', 'the holder disconnected this assistant');
        return fileResponse(
          await permissions.download(id, token, {
            signal: c.req.raw.signal,
            caller: { userId: principal.userId, clientId: principal.clientId },
          }),
        );
      })(c.req.raw);
    }
    return fileResponse(await permissions.download(id, token, { signal: c.req.raw.signal }));
  });

  // Staged attachment upload for a write call (D271): authenticated by its
  // single-use vault-sealed token in `X-Upload-Token`, body capped at 2 MiB by `bodySizeLimit`.
  app.put('/v1/attachment-upload/:id', refusals(UPLOAD_REFUSALS), async (c) => {
    const token = c.req.header('x-upload-token')?.trim() ?? '';
    const id = parseId('upload', c.req.param('id'));
    if (!token || !id) return apiError(c, 403, 'upload_invalid', 'missing or invalid upload token');
    const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
    const done = await permissions.completeUpload(id, token, bytes);
    return c.json(
      {
        upload_id: done.uploadId,
        filename: done.filename,
        media_type: done.mediaType,
        size_bytes: done.sizeBytes,
        sha256: done.sha256,
        status: 'ready',
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  // The owner's checks on writes, and the holder's own Ask me confirmations
  // of their assistant's writes and reads (`yours`), oldest first.
  app.get('/v1/reviews', async (c) => {
    const userId = userOf(c).userId;
    const limit = pageLimit(c.req.query('limit'), 100, 100);
    const cursor = await decodeCursor(c.req.query('cursor'), {}, 2);
    const after =
      cursor && cursor[0] instanceof Date && typeof cursor[1] === 'string'
        ? ([cursor[0].toISOString(), cursor[1]] as const)
        : null;
    if (cursor && !after)
      throw new ApiError(400, 'cursor_invalid', 'this cursor is malformed; start the list again');
    const [writes, reads] = await Promise.all([
      permissions.reviews(userId),
      permissions.heldReads(userId),
    ]);
    type Waiting =
      | { effect: 'mutation'; action: Action; id: string; createdAt: Date }
      | { effect: 'read'; execution: Execution; id: string; createdAt: Date };
    const waiting: Waiting[] = [
      ...writes.map((action) => ({
        effect: 'mutation' as const,
        action,
        id: action.id,
        createdAt: action.createdAt,
      })),
      ...reads.map((execution) => ({
        effect: 'read' as const,
        execution,
        id: execution.id,
        createdAt: execution.createdAt,
      })),
    ].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const rest = after
      ? waiting.filter((a) => {
          const at = a.createdAt.toISOString();
          return at > after[0] || (at === after[0] && a.id > after[1]);
        })
      : waiting;
    const page = rest.slice(0, limit);
    const names = s.assistantNames();
    const credentials = credentialIds(s, userId);
    const items = await Promise.all(
      page.map(async (item) => {
        const row =
          item.effect === 'mutation'
            ? {
                permissionId: item.action.permissionId,
                holderId: item.action.holderId,
                ownerId: item.action.ownerId,
                capability: item.action.capability,
                clientId: item.action.requestedBy,
                expiresAt: item.action.reviewExpiresAt,
              }
            : {
                permissionId: item.execution.permissionId!,
                holderId: item.execution.holderId,
                ownerId: item.execution.ownerId,
                capability: item.execution.capability,
                clientId: item.execution.clientId,
                expiresAt: item.execution.expiresAt,
              };
        const [permission, requester, owner, redirects] = await Promise.all([
          storage.as(userId).permissions.get(row.permissionId),
          permissions.person(row.holderId),
          permissions.person(row.ownerId),
          row.clientId ? s.auth.accounts.clientRedirects(row.clientId).catch(() => null) : null,
        ]);
        const yours = row.holderId === userId;
        const { account, connector } = await reviewWhere(s, userId, permission!, null);
        // On your own data it waits because its tool is Ask each time for this agent (D263).
        const capability = s.registry.capabilities().get(row.capability);
        const tool =
          yours && row.ownerId === userId && capability
            ? toolFor(capability, requestInput(capability, permission!.terms))
            : null;
        // Or set to Auto, which asked rather than approve it (D264), in the server's words.
        const auto = item.effect === 'mutation' ? item.action.auto : item.execution.auto;
        // Why the assistant made this call. A permission's purpose is its first
        // request's, so without one of its own, a call on your own data shows
        // the tool's words rather than another call's reason.
        const said = item.effect === 'mutation' ? item.action.purpose : item.execution.purpose;
        const purpose =
          said ??
          (row.holderId === row.ownerId && capability
            ? capability.approval.purpose
            : permission?.purpose) ??
          null;
        return {
          review_id: item.id,
          template: contract.namesIn(row.capability, null, termsInput(permission!.terms))
            .templateRef,
          effect: item.effect,
          expires_at: row.expiresAt.toISOString(),
          grant_id: row.permissionId,
          purpose,
          requester: brief(requester),
          account,
          connector_slug: connector,
          yours,
          assistant: row.clientId ? await names(row.clientId) : null,
          assistant_credential_id: yours ? await credentials(row.clientId) : null,
          assistant_client_id: row.clientId,
          // Embassy's own, as on a request (D142): who makes the assistant.
          agent_maker: row.clientId
            ? assistantMaker(row.clientId, redirects, requester?.username ?? null)
            : null,
          owner: brief(owner),
          // Embassy's own: the tool set to Ask each time, and the account it is on.
          asked_because: tool
            ? {
                tool_id: tool.id,
                tool: tool.label,
                account,
                note: auto && !auto.approved ? auto.note : null,
              }
            : null,
        };
      }),
    );
    const last = page.at(-1);
    const next =
      last && rest.length > limit ? await encodeCursor([last.createdAt, last.id], {}) : null;
    return c.json(items, 200, pageHeaders(next, waiting.length));
  });

  app.get('/v1/reviews/:id', refusals(REVIEW_REFUSALS), async (c) => {
    const userId = userOf(c).userId;
    const id = reviewId(c.req.param('id'));
    if (await heldRead(s, userId, id)) {
      const read = await permissions.readReview(userId, id as Id<'execution'>);
      return c.json(
        {
          review_id: read.execution.id,
          template: contract.namesIn(
            read.execution.capability,
            null,
            termsInput(read.permission.terms),
          ).templateRef,
          effect: 'read',
          status: 'pending_review',
          expires_at: read.execution.expiresAt.toISOString(),
          content: read.execution.attachment
            ? read.result.output
            : reviewContent(s, read.execution.capability, read.result.output),
          bindings: read.permission.terms.bindings ?? {},
          // The owner's account for the owner only.
          ...(await reviewWhere(
            s,
            userId,
            read.permission,
            read.result.accounts.length === 1 ? read.result.accounts[0]!.label : null,
          ).then(({ account, connector }) => ({ account, connector_slug: connector }))),
          attachment_download: read.execution.attachment !== null,
          deferred_details: 0,
        },
        200,
        { 'cache-control': 'no-store' },
      );
    }
    const held = await permissions.review(userId, id as Id<'action'>);
    const [{ account, connector }, choices] = await Promise.all([
      reviewWhere(s, userId, held.permission, held.account),
      permissions.reviewChoices(userId, id as Id<'action'>, c.req.raw.signal),
    ]);
    const bindings = {
      ...(held.permission.terms.bindings ?? {}),
      ...(held.bindings ?? {}),
    };
    return c.json(
      {
        review_id: held.action.id,
        template: contract.namesIn(held.action.capability, null, termsInput(held.permission.terms))
          .templateRef,
        effect: 'mutation',
        status: held.status,
        expires_at: held.action.reviewExpiresAt.toISOString(),
        content: held.input,
        bindings,
        account,
        connector_slug: connector,
        attachment_download: false,
        deferred_details: 0,
        // Embassy's addition: what the connector shows before they confirm.
        preview: previewOf(s, held.action.capability, held.input ?? {}),
        ...(choices && choices.options.length > 1
          ? {
              choices: {
                field: choices.field,
                noun: choices.noun,
                default_index: choices.defaultIndex,
                options: choices.options.map((o) => ({
                  account_id: o.account_id,
                  account: o.account,
                  ...(o.destination_id !== undefined
                    ? {
                        destination_id: o.destination_id,
                        destination: o.destination ?? o.destination_id,
                      }
                    : {}),
                  ...(o.primary ? { primary: true } : {}),
                })),
              },
            }
          : {}),
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  // The preview of an attachment held for this person to check.
  app.get('/v1/reviews/:id/attachment', refusals(REVIEW_REFUSALS), async (c) =>
    fileResponse(
      await permissions.reviewAttachment(
        userOf(c).userId,
        reviewId(c.req.param('id')) as Id<'execution'>,
      ),
    ),
  );

  // One staged attachment on a held write waiting for this person to confirm (D271).
  app.get('/v1/reviews/:id/attachments/:index', refusals(REVIEW_REFUSALS), async (c) => {
    const id = parseId('action', c.req.param('id'));
    const raw = c.req.param('index');
    if (!id || !/^\d+$/.test(raw))
      throw new AccessError('attachment_not_found', 'no such attachment');
    return fileResponse(await permissions.reviewWriteAttachment(userOf(c).userId, id, Number(raw)));
  });

  app.post('/v1/reviews/:id', refusals(REVIEW_REFUSALS), async (c) => {
    const userId = userOf(c).userId;
    const body = await parseBody(c, reviewDecision, null);
    const id = reviewId(c.req.param('id'));
    if (await heldRead(s, userId, id)) {
      const read = await permissions.decideRead(userId, id as Id<'execution'>, body.approve);
      return c.json({
        execution_id: read.id,
        // Still pending when the holder passed it to the owner.
        status:
          read.review === 'approved'
            ? 'succeeded'
            : read.review === 'pending'
              ? 'pending_review'
              : 'rejected',
      });
    }
    const action = body.approve
      ? await permissions.confirm(
          userId,
          id as Id<'action'>,
          body.account || body.destination
            ? { account: body.account, destination: body.destination }
            : undefined,
        )
      : await permissions.refuse(userId, id as Id<'action'>);
    return c.json({ execution_id: action.id, status: action.status });
  });
};
