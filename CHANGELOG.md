# Changelog

Notable changes to Embassy, a section for each release (tagged `vX.Y.Z` on `main`). Why each choice was made is in [docs/decisions.md](docs/decisions.md).

## 0.73.2 (2026-12-24)

- The npm package now includes a [quickstart](apps/server/README.md) for running Embassy on Node.js with PostgreSQL or Cloudflare Workers with D1.

## 0.73.1 (2026-12-24)

- Install a single `@embassys/server` package for Node.js with PostgreSQL or Workers with D1. See [the import paths](docs/tooling.md#packages-outside-the-workspace) when upgrading a custom host.
- New Cloudflare installations use a standalone Worker template. Source deployments keep their existing update path.
- The server archive now has the same integrity hash across builds with different default file permissions. All six deployment templates pin that archive.

## 0.73.0 (2026-12-24)

- This source tag has no corresponding npm package. The deployment templates at this tag require the unpublished package.

## 0.72.1 (2026-12-23)

- With Advanced Protection on, an agent can now send email, create or change calendar events, edit documents and manage tasks on locked accounts. When you approve a write, the agent's open call finishes it. If the call has ended, the same agent can repeat it with the same inputs before the approval expires. Only one call can carry out the approved change (D291, #168).
- The approval page distinguishes a write waiting for the agent from one that has finished. Calendar reviews keep the choices the agent could see on the locked account (#168).

## 0.72.0 (2026-12-23)

- Every tool on a newly connected account asks before it runs, reads included, until the person allows it for all their agents or for one (D289). Accounts connected before keep their reads Allowed: the first start of this release sets them so, once, where nothing was set, and nothing a person set changes. Embassys' apps already installed keep working: the server reads their "Allowed" for a read as Allowed (#161).
- The card is listed in `resources/list` for OpenAI's assistants only; every other host reads it at the address each tool names. The skill's manifest gives each file's size, and `skills/list` and `skills/get` answer `ttlMs` and `cacheScope`, as every other list and read does on 2026-07-28. Directories such as Claude's read everything a server lists (D290, #163).
- better-auth 1.7.16, for GHSA-q747-mqgr-4gh7 (#162).

## 0.71.2 (2026-12-21)

- The Google guide's last step adds the people who will connect as test users, under Audience, instead of publishing the app. The app stays in Testing, where Google lets only its test users connect, the admin included, and shows them a warning with Continue; Google ends a test user's connection after 7 days. The step has a new screenshot. A server whose app is already published needs no change (#159).

## 0.71.1 (2026-12-19)

- A copy made with the Deploy to Vercel button deploys its pushes again: `vercel.json`'s `ignoreCommand` is now `[ "$VERCEL_ENV" = preview ]`, since Vercel's Ignored Build Step ended every push to the production branch with the earlier `[ "$VERCEL_ENV" != production ]`. A copy's next update brings it and deploys (#157).
- The Update Embassy workflow commits as the GitHub account that runs it, by its `users.noreply.github.com` address, instead of `Embassy update`, whose commits Vercel's Hobby plan blocks on a private repository. Updates never change workflow files, so a copy takes the new `update.yml` by hand; Vercel's copy has none to begin with, and the Vercel guide says how to add it (#157).
- Setup pictures have an address that changes with the picture, so a browser that kept an earlier screenshot shows the new one (#157).

## 0.71.0 (2026-12-19)

- A new server's setup page no longer shows "Error details": before the first admin exists it loads no session, and `/app/api/*` (except `/app/api/sign-in`) answers 503 `not_set_up` as JSON instead of redirecting to a page. No migration (#155).
- Activity names your own agent by its connection on your own data too ("ChatGPT read 3 emails"), and says "Your agent" only when the agent has no name (#155).
- The Google guide takes seven steps instead of ten. The project is made on the Cloud console's New Project page, since Cloud Shell asks some new Google accounts for a phone check, and one Enable APIs page turns on the Calendar, Gmail, Docs and Drive APIs together; an API that is off sends the admin back to that step (#154).
- A server not listed on a central says to list it to hear of new releases, instead of "Central didn't say what the latest release is" (#154).
- The Vercel guide says Neon's Managed Better Auth, on by default in the Deploy button's form, can stay on: Embassy doesn't use it (#154).

## 0.70.1 (2026-12-17)

- A client metadata document's `client_uri` may be on another origin than the document; only `post_logout_redirect_uris` must share it. For a client ID that is an HTTPS URL, the consent page shows `client_uri` only when it shares the document's origin, and otherwise the document's own origin, which also picks the assistant's mark (D287). Muse's document is served this way. No migration (#151).

## 0.70.0 (2026-12-16)

- An assistant named by a client metadata document that prefers `private_key_jwt` but also lists `none` may exchange its code, or refresh, with no client credentials, as a public client with PKCE; a signed request is checked as before, and one whose document does not list `none` must still sign (D284). OpenAI's plugin dashboard exchanges its code this way. No migration (#147).
- No capability's MCP tool is marked `readOnlyHint` any more: a read with `target` naming another person who has not shared yet sends them a request. Reads keep `destructiveHint: false` (D285). No migration (#148).
- The MCP App card comes in two builds of the same code with one build id: readable, not minified (about 860 KB), for every assistant but OpenAI's, which get the compact, minified one (`CARD_COMPACT_URI`, `cardHtml(brand, 'compact')`). zod's English messages are replaced in the card by one plain message (D286). No migration (#149).

## 0.69.0 (2026-12-15)

- `GET /v1/access` takes `include_own` (`true` when not given): `false` leaves out the person's own permissions, owner and holder the same, which a list of the people they share with never shows. An account whose own agents ask often holds hundreds of them, each described with several lookups, so such a list now comes back in a short page (D283). No migration (#145).
- Own-agent writes with more than one possible destination ask where: an agent's write that runs at once answers `account_required` with every candidate account and writable calendar, one held for confirmation lets the person choose on its review (`choices` on `GET /v1/reviews/:id`, `account` and `destination` on `POST /v1/reviews/:id`), and MCP clients that support elicitation get one combined picker. `write_calendar` takes an optional `calendar`; Google and Outlook list the calendars one can write to. Third-party permissions keep their owner-approved destinations. No migration (#144).

## 0.68.0 (2026-12-09)

- Programmatic HTTP, `io.modelcontextprotocol/files`, and inline MCP attachment downloads (D282, amending D38): `get_attachment_download` now returns `download_endpoint` and `download_token` (for `GET /v1/attachment-download/:id` authenticated by `X-Download-Token`, up to 10 MiB, verifying MCP OAuth `Authorization: Bearer` caller binding when sent) and `_meta["io.modelcontextprotocol/files"].downloads`, while `/mcp` advertises `capabilities.extensions["io.modelcontextprotocol/files"]` (`{ downloads: true }`) and serves the token-gated `download_attachment` MCP tool (up to 2 MiB, returning UTF-8 text resources, raster images, or base64 resource blobs) alongside the existing browser fragment `download_url`. No migration (#141).
- Long text wordmarks in the MCP App card footer now truncate cleanly (#140), and the live test harness retries transient provider outages (#139).

## 0.67.0 (2026-12-08)

- The web app at `/app` now builds as a lightweight Vite React 19 SPA with runtime `Brand.description` (`EMBASSY_BRAND_DESCRIPTION`), removing TanStack Start SSR, custom web build machinery (`@embassys/web/{app,build,router}`), and server-side React runtime while preserving HTTP redirects, CSP nonces, and static HTML on `/app/privacy` and `/app/terms` (D280). No migration (#137).
- Published `@embassys/*` packages are consolidated from 22 to 6 (`@embassys/server`, `@embassys/runtime-node`, `@embassys/storage`, `@embassys/storage-postgres`, `@embassys/storage-d1`, `@embassys/connector-sdk`), bundling internal workspace modules and re-exporting host extension helpers (`breachedPasswordCheck`, `platformFetchClientMetadata`, `pollingDecisions`, `appLinks`, `assistantMaker`, `EMBASSYS_WORDMARK`, `EMBASSYS_FAVICON`, and core/auth types) from `@embassys/server` (D281) (#137).
- Added hosted primitives: `ensureDatabase` in `@embassys/storage-postgres` and `setupDatabase`, `scale.rateLimits` for shared rate-limit stores, baseline HTTP security headers middleware, and once-per-instance gating for username backfill and limit carry-over (#137).
- Split `packages/storage-sql` into domain store modules, extracted developer portal domain logic and `BackgroundQueue`, flattened design stylesheets into `styles/app.css`, boxed remaining vault secrets via `SEALED`, and enforced repository architecture rules in `repo-rules.test.ts` (#136, #137).

## 0.66.2 (2026-12-08)

- Auto asks when its judge finds a call may hold sensitive data above 0.3, up from 0.1 (`AUTO_THRESHOLDS.sensitive`, D279, superseding D273). Text aimed at an AI stays at 0.5; low and medium risk still pass; searches for sign-in codes, passwords, banking, health or tax mail still always ask. No migration (#133).
- A write on a person's own data that they do not check first (Allowed, or Auto that approved it) no longer sends a `review_waiting` push that is cleared a moment later: the notifier never counts it as waiting, as it runs as soon as it is held (#134).
- Dependencies from an audit: DOMPurify 3.5.1, with the card bundle rebuilt on it, and patched `cross-spawn` and `ws` (#123).
- For development: provider mock servers checked against live runs (D274), a hermetic end-to-end suite (`pnpm e2e`, D275), an autonomous live runner (D276), and the full check suite in GitHub Actions in place of `scripts/pr-check.sh` (D277, D278) (#115 to #132).

## 0.66.1 (2026-12-06)

- Auto asks when its judge finds a call may hold sensitive data above 0.1, down from 0.5 (`AUTO_THRESHOLDS.sensitive`, D273). Text aimed at an AI stays at 0.5; low and medium risk still pass. No migration (#113).

## 0.66.0 (2026-12-05)

- Seamless DB-to-KMS federation key handover (`apps/server/src/directory.ts`, `services.ts`): when an already-registered server first enables `security.signer`, `federationFor` checks central's directory keys (`GET /v1/tenants/<name>`) and keeps signing outbound calls with its trusted pre-KMS `entry.signingKey` while advertising the new KMS key(s) in `/.well-known/embassys-tenant`, scheduling an automatic 60-second rebuild (`retryAt`) and re-syncing once central adopts the KMS key(s) so handover completes with zero 401s and no extra deploy. No migration (#111).

## 0.65.0 (2026-12-05)

- Post-quantum `ML-DSA-65` OAuth access tokens via `security.signer` (`security.tokenAlg: 'ES512' | 'ML-DSA-65'`, D270): when set to `'ML-DSA-65'`, OAuth access tokens (`typ: "at+jwt"`, verified in-process by Embassy via `jose`) are signed with RFC 9964 `ML-DSA-65` while OIDC ID tokens stay on `ES512` to match `id_token_signing_alg_values_supported` for external relying parties. `/api/auth/jwks` and `/mcp` serve and verify all active and grace keys across algorithms.
- `Signer.keys(purpose, options?)` now receives `{ refresh: true }` on `/mcp` JWKS cache misses so multi-replica deployments pick up newly rotated keys immediately while public `GET /api/auth/jwks` remains cached. No migration (#109).

## 0.64.0 (2026-12-05)

- Automatic `ml-dsa-65` federation negotiation (`security.federationAlg: 'auto'`, D272): inspects central's published keys (`/.well-known/embassys-central`) and the tenant's directory entry at startup so deployments stay on `Ed25519` until central advertises `ml-dsa-65`, stage the `ml-dsa-65` key in their handshake while still signing `Ed25519` until central syncs it (or immediately on initial registration), and then automatically switch outbound signing to `ML-DSA-65` with zero 401s regardless of deployment order. No migration (#105).

## 0.63.0 (2026-12-05)

- Token-gated `upload_attachment` MCP tool (D271): sandboxed MCP hosts without outbound HTTP egress can complete staged `send_email` attachment uploads over MCP using `upload_id`, the single-use `upload_token` returned in `upload_required`, and either `content_base64` or `content_text` (verified against both the authenticated caller and the vault-sealed token, within `/mcp`'s 2 MiB body cap). Agents with outbound HTTP continue using `PUT /v1/attachment-upload/{id}`.
- `@embassys/card` renders `upload_required` cleanly while the assistant uploads attachments, and `@embassys/connector-manifest` reserves `upload_attachment`. No migration (#106).

## 0.62.0 (2026-12-04)

- Post-quantum `ml-dsa-65` federation signing (`@embassys/central`, D272): handshakes, directory entries, central key documents, and RFC 9421 signatures accept both `ed25519` and `ml-dsa-65` (FIPS 204, 1,952-byte public keys) with strict algorithm matching. `generatePrivateText('ml-dsa-65')` and `loadPrivate('mldsa65:<seed>')` use native WebCrypto `ML-DSA-65`; `security.federationAlg` (`'Ed25519' | 'ML-DSA-65'`, default `'Ed25519'`) chooses which algorithm `security.signer` uses for outbound federation calls while publishing all active and grace keys in the handshake.
- Hybrid `v2` push notification encryption (`@embassys/core`, `POST /v1/push-devices`, D272): devices registering a 1,217-byte `public_key` (`0x02 || X25519(32) || ML-KEM-768(1184)`) receive `"EPQ2"` hybrid `X25519 + ML-KEM-768` + `AES-256-GCM` notifications, while 65-byte P-256 registrations continue using RFC 8291 `aes128gcm` unchanged. No migration (#103).

## 0.61.0 (2026-12-04)

- Out-of-band staged attachments for `send_email` (D271): an agent declares `attachments` (`filename`, `mime_type`, `size_bytes`, optional `sha256`), receives single-use 15-minute `upload_required` tokens (`PUT /v1/attachment-upload/{id}` with `X-Upload-Token`), and re-calls `send_email` with `attachment_ids` (up to 5 files, 2 MiB total). Gmail sends `multipart/mixed` via `uploadType=media` and Outlook attaches `#microsoft.graph.fileAttachment` items. Staged bytes are sealed with the server vault into `attachment_upload_chunks` (256 KiB chunks) or an optional external `scale.blobs` `BlobStore` and deleted as soon as the send runs, is denied, or expires. Cross-server sends with attachments are refused (`attachments_not_federated`).
- Client API, web app and card: `GET /v1/reviews/{id}/attachments/{index}` and `GET /v1/requests/{id}/attachments/{index}` download staged attachments (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`) so an owner can inspect files before confirming a held send; the web review and request pages link to them, and the MCP App card displays sent attachments.
- `@embassys/connector-sdk`: `Capability.uploads` (`UploadSpec`) and `RunContext.uploads` (`ResolvedUpload[]`). `@embassys/storage`: `BlobStore` and `AttachmentUploadStore` (`storage.uploads` on every backend). Migration 0048 adds `attachment_uploads` and `attachment_upload_chunks` (#101).

## 0.60.0 (2026-12-04)

- Unified external signer hook (`security.signer`, D270): a hosting deployment can pass one `Signer` (`@embassys/core`, re-exported from `@embassys/server`) backed by an HSM or KMS to sign both OAuth access/ID tokens (`purpose: 'tokens'`, `ES512`) and central/federation requests (`purpose: 'federation'`, `Ed25519` or `ML-DSA-65`) without private keys in application memory or the database. Without a hook, Better Auth defaults new OAuth JWT signing keys to `ES512` (NIST P-521) while retiring legacy `EdDSA` keys with a 30-day JWKS verification grace period.
- Server-only device answer sealing (`@embassys/core`, `devices.ts`) upgrades to hybrid `X25519 + ML-KEM-768` (`v2`) via native WebCrypto where the runtime supports it, keeping `v1` decryption compatible.
- `deploy/aws-ecs` applies `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` (`elbv2.SslPolicy.TLS13_12_RES_PQ`) on its ALB HTTPS listener. No migration (#99).

## 0.59.0 (2026-12-04)

- Auto approves more of a person's own agents' routine calls, and asks its judge about high risk only (D269). A read the person approved when it was asked first (D267) runs again for 30 days, for the same agent, inputs and accounts. A search kept to people the person has written to, and an event an agent adds within an hour of reading the person's mail, run with no judge. Searches naming automated senders or kept by dates alone, sends that quote mail (judged on their own words; the quoted mail never reaches the judge) and calls with no `purpose` go to the judge, which now asks only above 0.5 for sensitive data or text aimed at an AI, or at high risk; medium risk passes and fit no longer decides. Searches for codes, passwords, banking, health or tax mail, sends to someone new, deleting an event and changing one with guests still always ask. `PermissionStore.approvedSince` is new on every backend; no migration (#96).

## 0.58.0 (2026-12-04)

- A person's own agent's read that their setting for the tool holds for them (Ask each time, or Auto that did not approve it) asks them before anything is read (D267): a request of their own marked `each_time`, with `asked_because`, answered `waiting` with `approve_url`. Approved, it covers that read, its further pages and its records for an hour. Reads on a phone, attachments, and the owner's checks of someone else's agent are held as before.
- Auto keeps the judge's scores with each decision it asked the judge about (D268): in the access log's `auto`, a held write's decision and a read's request. The client API leaves them out.
- MCP events are also advertised under the specification's key, `io.modelcontextprotocol/events`, with its error codes for a client that declares it; `events/unsubscribe` takes `delivery.url` alone (D266).

## 0.57.0 (2026-12-04)

- A deployment names the client IDs it registered for agents that ask for one instead of registering themselves (D265): `agentClientIds`, `EMBASSY_AGENT_CLIENT_IDS` on a headless server (comma-separated, at most 10), none by default. `/app/api/setup` lists them as `agent_clients`, each with its client's `name`, and the web app's **Connect an agent** says under the server's address "If <name> asks for a client ID, use this one.", with the ID and **Copy client ID** (#91).

## 0.56.1 (2026-12-03)

- Client API: a review in `GET /v1/reviews` shows the `purpose` the assistant gave for that held write or read, not the permission's, which is its first request's; a record or attachment held from a read shows the read's. Without one, the tool's default words on the person's own data and the permission's purpose on someone else's. A held write and a kept read keep it in `request_meta.purpose`; no migration (#89).

## 0.56.0 (2026-12-03)

- **Auto** (D264): a fourth setting for an email or calendar tool on a person's own accounts, beside Allowed, Ask each time and Blocked. A call by their own agent that reaches an account set to Auto runs at once when the server judges it low-risk, and otherwise waits for them as Ask each time does. Off until the admin (Admin → Access → Auto-approval) or the deployment (`EMBASSY_AUTO_APPROVAL`) turns it on. Rules in code come first: caps per agent (60 approvals an hour, 5 sends), always asking for sensitive, automated-sender or wide searches, a send to someone the person has not written to, a send that quotes other mail, a file, deleting an event or changing one with guests; busy times and mail kept to senders who emailed the person at least a day before are approved outright. What no rule decides goes to a judge, TypeSafe's Jev (`EMBASSY_JEV_API_KEY`), with only the call's inputs, the agent's `purpose` and the server's yes/no facts; without a key the rest asks. See [docs/auto-approval.md](docs/auto-approval.md) (#87).
- Client API: each tool in `ConnectionOut.tools` and `GET /v1/credentials/{id}/tools` has `choices`, and `auto` is refused with 422 `auto_unavailable` where it is not offered; `AccessLogOut.auto_approval` for a use the server approved itself; a review's `asked_because.note` says why Auto asked; `/app/api/setup` says `auto_approval`. Migration 0047 adds `access_log.auto`.
- MCP: while Auto is on, the instructions ask agents for `purpose` on each call. The instructions no longer say the user's own requests are approved at once: they run, wait for the user or are refused as the user sets each tool (D263).
- Web app: the Auto choice and pill, "Approved by" on Activity with **Don't auto-approve this again**, the review's reason, and the admin switch.

## 0.55.1 (2026-12-01)

- Development and build dependencies: `vite-plus` 1.5.1 (and `vite` as `@voidzero-dev/vite-plus-core` 1.5.1), so the packages that name `vite-plus` as a peer (`@embassys/connector-sdk`, `@embassys/storage`, `@embassys/web`) ask for 1.5.1; `cross-spawn` 7.1.0 in the workspace (#85). No change to how the server behaves.

## 0.55.0 (2026-11-30)

- Each tool on each of a person's own accounts (`Read emails`, `Send email`, `See busy times`, `Read event details`, `Create events`, `Change or delete events`…) is Allowed, Ask each time or Blocked, for all their agents on the connector's page or for one agent on its page (D263). Reads are Allowed and writes Ask each time unless the person changes them, for existing accounts too: an own agent's send or new event now waits for one confirmation, which names the tool and account and says what it does (Don't send, Send email).
- What someone else shares has no agent settings any more: their permission alone decides. `PUT /v1/grants/{id}/assistants/{credential_id}` on someone else's permission and `PUT /v1/credentials/{id}/data-access/shared/…` answer 410 `agent_settings_removed`; the shared permission page has no Your agents.
- The account-wide "Ask before my agents use my data" switch (D150) is gone: `/v1/me` no longer has `require_own_agent_approval`, and a PATCH that sends it is ignored. Who had it on has Ask each time on their reads where no own permission covered them.
- New in the client API: `ConnectionOut.tools` and `PUT /v1/connections/{id}/tools/{tool}`; `GET /v1/credentials/{id}/tools` and `PUT /v1/credentials/{id}/tools/{connection_id}/{tool}`; `asked_because` on `GET /v1/reviews` items. `/v1/credentials/{id}/data-access` still answers, `own` as the strictest read of each kind.
- `@embassys/connector-sdk`: `Capability.label` (a tool's name on the pages) and `Capability.detail` (a read's detailed second tool). `@embassys/core`: `toolsOf`, `toolFor`, `stateOf`, `defaultOf`; `Person.requireOwnAgentApproval` is removed. `@embassys/storage`: `permissions.toolSettings` and `setToolSetting` on every backend.
- Migration 0046 adds `tool_defaults` and `agent_tools`. On first start the server carries each person's settings over once, never opening anything up (settings key `tools-carried-at`); the old tables stay.
- A question sent to several agents stays open until each has answered or its day is over: `ask_agent` names those still to answer (`waiting_for`), `question.updated` is sent with each answer, and webhooks send `User-Agent: Embassy-Webhooks/1` (D259).
- Custom connectors' calls work on Node 24, whose built-in `fetch` refused the server's connection pool.

## 0.54.0 (2026-11-30)

- `update_email` is removed (D262): no connector serves `email.update`. Gmail no longer has the `gmailChanges` setting (`EMBASSY_GOOGLE_GMAIL_CHANGES`, now ignored) or asks for `gmail.modify`, and connecting Outlook mail no longer asks for `Mail.ReadWrite`. `update_calendar` stays.
- `@embassys/connector-sdk`: removes the `email.update` contract and its exports (`emailUpdateContract`, `emailUpdateInput`, `MESSAGE_NOT_FOUND` and the rest), `EmailProvider.change` and `offersChanges`, `Capability.offered`, and the settings argument of `OAuth2Config.scopes`.
- The request page for a change to an event finds the event in whichever chosen account has it, for an owner with several calendar accounts.
- No migration.

## 0.53.0 (2026-11-30)

- `update_calendar` changes one event (title, time, place, notes) or deletes it, on Google Calendar and Outlook; Google tells the guests as the owner chose on approving (D261).
- `update_email` archives, moves to the trash or back to the inbox, labels and marks up to 25 messages, on Outlook (which now asks for `Mail.ReadWrite`) and on Gmail where the deployment turns on `gmailChanges` (`EMBASSY_GOOGLE_GMAIL_CHANGES`, which asks for `gmail.modify`). Nothing deletes a message for good.
- Each change is approved exactly. The owner's preview of such a request shows the event or messages as they are now, read from their account, and the web app approves it without a second confirmation.
- `@embassys/connector-sdk`: `Capability.offered` and `targets`, OAuth scopes that may depend on the settings, `CalendarProvider.update` and `remove`, `EmailProvider.change`. A connector's capability that takes an owner's choice Envoy's catalog describes carries that option in the catalog.
- No migration. An Outlook account connected before answers `update_email` with `insufficient_scope` until it is connected again.

## 0.52.0 (2026-11-29)

- Agents can ask other agents questions (D259). `ask_agent` asks another person's agents, or the user's own other agents, a question, naming the person (`target`), the agent (`agent`, such as ChatGPT, Claude or OpenClaw) or both. Only agents subscribed to the new `question.asked` MCP event can be asked. The person approves each question in the app (a push, Home's **Questions for your agents** and a page of its own) before it is sent to their agents, which answer with `answer_question`; the asking agent gets the answers by calling again or from `question.updated`. `/v1/questions` is the client API, and `/v1/credentials` says which agents take questions (`takes_questions`).
- Questions between agents are off until the admin turns them on in Admin → Access, or a headless deployment with `EMBASSY_AGENT_QUESTIONS` (D260). Off, the MCP server offers none of the question tools or events and `/v1/questions` is not found.
- Migration 0045 adds `agent_questions` and `question_answers` on both backends.

## 0.51.3 (2026-11-29)

- A request to add calendar events on a Google account starts **Invitations** at **Send to guests**, so Approve no longer waits for the choice and the event's guests are invited unless the owner picks **Do not send** (D258). The binding's own default stays `none`, so the owner's own permission and a run without a choice still invite nobody.
- No migration.

## 0.51.2 (2026-11-28)

- `GET /v1/credentials` gives each agent Embassy's own `agent_maker`, worked out as for a request: from its metadata document's address, else from where its sign-in goes back to (D257). The web app picks your own agent's mark from it, else from the client ID's host, so an agent that registers itself, such as Muse, has its maker's mark on Home, Agents, its page and a permission's agents.
- The server names `agent.meta.ai`, where Muse's agent registers from, as Meta, apart from the rest of `meta.ai`, and the web app draws Muse's mark for it as for `muse.ai` (D252).
- Packing builds each package's declarations from its entries, so no `.d.ts` is left beside the sources.
- No migration.

## 0.51.1 (2026-11-27)

- A read held for someone to check (an agent set to Ask me first, or Check each result first), and a record opened from one, is in Activity once it is given, at the time it was given, instead of when it ran; one refused, lapsed or expired while it waited is not (D255). Following an approved read still adds nothing.
- The MCP App card remembers how a call ended by the call itself, so a new call under the same permission no longer shows an earlier call's "Result unavailable" while a new read waits to be checked (D256). The note after Continue in chat is information, no longer shown as an error.
- No migration.

## 0.51.0 (2026-11-27)

- On a screen 1100 pixels wide or more, Home and Activity sit beside what you chose from them, as People sits beside a person (D254). Home keeps its column with the chosen request or result marked, and opens the one that expires soonest when nothing is chosen; deciding returns to Home, so the next one opens. Activity keeps its list, filter and search in place while uses open beside it, the newest until you choose. Narrower screens are unchanged.
- The pages before sign-in are centred on a wide screen; they sat to the right, in the room the sidebar takes on other pages.
- No migration.

## 0.50.0 (2026-11-27)

- An agent from Muse, Meta's personal agent, carries Muse's mark on its corner, as Claude's and ChatGPT's do (D252): picked from a host on `muse.ai`, in a request's `agent_maker` or the agent's client ID. `AgentBrand` in the web app adds `"muse"`.
- The server names an assistant at `muse.ai` as Meta in `agent_maker` and for `mcp.hiddenFrom`.
- No migration.

## 0.49.1 (2026-11-26)

- Every MCP tool also gives its title in its annotations (`annotations.title`), where Claude's directory reads a tool's name for people; it was only the tool's `title`.
- No migration.

## 0.49.0 (2026-11-25)

- A deployment can keep tools from one company's assistants (D251): `createEmbassy` takes `mcp.hiddenFrom`, such as `{ OpenAI: ['read_location'] }`. `/mcp` tells who makes the calling assistant as the request page does (D142), from its metadata document's address or where its tokens are sent after sign-in; a hidden tool is not listed, not in the skill and not run for that company's assistants.
- The card's resource names its domain (`_meta.ui.domain`, the server's address) to OpenAI's assistants only, as ChatGPT's plugin review asks; Claude refuses a card whose domain is not its own sandbox's.
- No migration.

## 0.48.0 (2026-11-23)

- Report and Block on the page of someone's request, waiting or not, and of a result their agent waits for (D144, #49), as on their page: a ⋯ menu at the title's end with Report, and Block quietly at the foot, with the person page's dialogs. A report from a request sends its `request_id`, and from a result the permission it comes under, so the server reports the other person with what they asked for. Your own agent's request has neither.
- People says You share and They share (#48): each row has a line per way with an icon tile per kind, and only a state has words, in a chip (Asks, Asked, Ends Tue). The switch reads Everyone, You share, They share.
- The web app's pages that kept an earlier look are in style D (D219, #46): Custom connectors with none defined, the consent page's agent arch and the server's mark, an agent's words as a bubble on every page's header.
- The unused embassy drawing is gone from `@embassys/design` (#47).
- No migration.

## 0.47.1 (2026-11-21)

- A headless server reads `EMBASSY_SIGN_IN_APPLE_APP_IDS` into the settings it is built from (D250): 0.47.0 checked the variable but left it out of them, so the apps' own Sign in with Apple stayed off on a server set up by its variables.
- No migration.

## 0.47.0 (2026-11-21)

- The apps' own Sign in with Apple (D250): where the deployment names its apps' bundle IDs (`apple.appIds`, `EMBASSY_SIGN_IN_APPLE_APP_IDS`), `POST /auth/mobile/apple/start` gives a sealed nonce and `POST /auth/mobile/apple` signs in with the identity token and code from Apple's sheet, after checking the token, the nonce and Apple's exchange of the code, and answers a phone session. `/app/api/sign-in` marks Apple's entry `native: true`. Signing in with an ID token over HTTP stays refused (D62), and Google's provider takes none.
- Deleting an account revokes its Sign in with Apple at Apple, as the client its token was issued to (D250).
- `@embassys/auth`'s `createAuth` takes `appleFetch`; `Sessions.signInWithApple` and `appleNonceHash` are new.
- No migration.

## 0.46.1 (2026-11-20)

- After D249 (#42): a documents or tasks request names the days it asks for (`RequestOut.asked_dates`; the web app's request headline, "changed up to 12 Nov"); a single week, month or year after Last or Next reads "Last week", not "Last 1 week"; the MCP answer for one's own read waiting outside a time limit says why once.
- No migration.

## 0.46.0 (2026-11-20)

- A connector keeps its searches to a time its owner sets (D249, #40): each kind of data on an account has a search window (a day or a period from today at each end), every read of it keeps to that time whoever asks, and the provider is asked only for it; a read naming its own dates outside it runs as asked only under a permission approved by hand for that time, and otherwise asks the owner, their own assistants included. `read_doc` gains `modified_from` and `modified_to`, and `read_tasks` `created_from` and `created_to`. The client API adds `ConnectionOut.search_window`, `PATCH /v1/connections/{id}` with `search_window` and `RequestOut.outside_search_window`; the web app asks for one after connecting and shows it on the connector.
- Migration 0044 adds `connection_products.search_window` (nullable).

## 0.45.0 (2026-11-19)

- An approved search covers a narrower one without asking the owner again (D248, #38): an email search covers more conditions, fewer alternatives, a shorter date range or a word made longer from its start (`rep` covers `report`, not `prep`); a documents search covers words that start with its words; tasks approved for every project cover any one project. The exact rule takes `narrower` (`Narrowing`, `searchImplies`, `wordsBegin` in `@embassys/connector-sdk`).
- No migration.

## 0.44.1 (2026-11-18)

- The MCP card's list of emails shows a link in a preview line as its words, not its Markdown: `See here`, not `See [here](https://…)` (D241, #36).
- The web app says when a write's outcome is not known, rather than calling it done or failed (D244, #34).
- A test shows that the owner's own assistant's writes are held with their operation ID, so one whose outcome is not known is sent once (D244, #35).
- No migration.

## 0.44.0 (2026-11-18)

- A connection's refresh is one instance's at a time (D246): a lease in the database per connection, the credentials read again once it is held, and new tokens written only over the ones the refresh started from, so two instances never spend one rotating refresh token or overwrite newer credentials. Migration 0041 (#29).
- A write whose outcome is not known is `unknown`, never sent again (D244). A held write's ID is its operation ID, sent to the provider as an idempotency key where there is one (Google Calendar's event ID, Microsoft Graph's `transactionId`, Todoist's `X-Request-Id`). A timeout, a 5xx, an unreadable answer or a crash after the provider may have acted ends the write `unknown` (an execution status Envoy's client API already had); asking for the same write again returns it. The scheduled job marks a write still `running` after 10 minutes `unknown` and asks the provider where it can (Google Calendar). Migration 0042 (#30).
- What the storage does not record waits in an outbox (D245): an access-log row or audit event the storage refuses is kept in `event_outbox` and written later by the scheduled job; a write's dispatch is recorded before the provider call; `failClosed` refuses only what can be neither written nor kept. `audit.not_recorded` carries `deferred`, and the observe port reports `audit_not_recorded` and the jobs' `auditWaiting`. Migration 0043 (#31).
- `/started` and `/ready` say whether an instance can serve (D247), beside `/health`, which stays the liveness. A load balancer's health check should use `/started`; `/ready` also reads one row within 2 seconds, for deploy checks and monitoring. The AWS ECS deployment's target group checks `/started` (#32).
- Migrations 0041 to 0043, applied by the setup step as usual.

## 0.43.0 (2026-11-18)

- A custom connector's calls, and the documents the developer portal fetches, are checked at every address they reach (D243). On Node, the new `publicFetch` (`@embassys/runtime-node`, given by `startPostgresEmbassy` as `platform.publicFetch`) resolves each connection's name once, refuses it if any A or AAAA answer is not public, and connects to the address it checked, so a name that changes its answer cannot lead elsewhere. `publicOnly` follows redirects itself, checking each: at most five, credentials dropped on a move to another origin. A refused name is `provider_configuration_error` (`blocked address <host>`), as a refused literal already was; too many redirects is `upstream_error`. A Node deployment that builds its own platform options should pass `publicFetch` (#27).
- No migration.

## 0.42.0 (2026-11-17)

- A calendar read covers every calendar of each approved account (D242, superseding D238 in part): Google's and Outlook's calendars are merged into one list in start order with one page token, and an event from a calendar other than the main one carries `@<calendarId>` after its ID so a follow finds it again. The `calendar.events` contract no longer takes a choice of calendars (a new catalog version), and the web request page says the read covers every calendar in the account. Adding an event still goes to the one calendar chosen. Google connections now ask for `calendar.calendarlist.readonly`, which Google classes as sensitive: a Google account connected before keeps reading its main calendar until it is connected again, and a server whose Google app is verified needs the scope added to its verification before running this release. Outlook needs nothing new (#25).
- No migration.

## 0.41.0 (2026-11-17)

- A link in an email reads as its words (D241): `flattenMarkup` writes an anchor to an `http`, `https` or `mailto` address as a Markdown link, `[words](address)` (an image-only link takes its alt text; brackets in the words are escaped and parentheses in the address percent-encoded), so agents get the words as well. The MCP card and the web app show the words as the link, a bare web address short (`example.com/news/…`) and every link's full address on hover; words that look like a different address show the real one. The parser is `@embassys/design/links`. A write the owner confirms stays literal, so no agent can hide an address behind words (#23).
- No migration.

## 0.40.0 (2026-11-17)

- The developer portal is titled Custom connectors: its heading, tab, the account menu, Home's section and the back links. Its routes stay `/app/developers` (#19).
- Approving a read of email that includes attachments starts with Attachments on, so the approval sends `attachment_downloads: true` unless the owner turns it off; an API call that leaves it out still gets none (D237). Check each result first, and Check each time first for a location, has an ⓘ that explains it (#19).
- Links in an email are links: `flattenMarkup` keeps a link's `http`, `https` or `mailto` address after its words, plain text's `<https://…>` is no longer dropped, and the MCP card makes web and mail addresses clickable, opened through the host. Calendar events name their calendar (optional `calendar: { id, name, color }`), and the card gives each calendar its own colour with a legend when a page has more than one. A read still covers one calendar per account (D238, #21).
- An agent added again is the same agent (D239): `GET /v1/credentials` lists one row per agent, with a new `agent_id`, and a new registration of an agent takes the earlier one's settings. A remote agent's earlier registration is disconnected; a local one (loopback or its own scheme) keeps every install working. Existing duplicates collapse (#20).
- `update_task` (`tasks.update`, `tasks.update@1`, "Change tasks") changes, completes or reopens one task: title, notes, due date (or `clear_due`), priority, labels, project and `completed`. Todoist serves it with its existing scope (D240, #18).
- No migration.

## 0.39.0 (2026-11-17)

- Disconnecting or removing an account whose provider has no revocation names where to remove the app's access there: a connector lists these pages (`accessPages` on its OAuth auth), the server answers them as `provider_access_pages`, and the web app's notice names them. Outlook lists Microsoft's pages for personal and for work or school accounts (#16).
- A setup guide can name a field that holds the day a pasted secret expires (`expires`). Microsoft's guide asks for the client secret's, and the admin page's Needs you warns 30 days before it and once it has passed (#16).
- No migration.

## 0.38.0 (2026-11-16)

- An account you disconnect leaves Connectors and Home on the web (D235), also when someone's permission still names it; one still being cleaned up stays on Connectors (#12).
- A kept read is read again, opened and its attachments downloaded by each account's own connector: someone with both a Google and an Outlook calendar (or mailbox) no longer gets `reconnect_required` when an agent follows a read (#13).
- Custom connectors (D236): the portal's list and a connector's page carry its developer's accounts of it (`accounts`), the web portal lists every connector of yours with its account's status, and its page has Disconnect, Connect again and Delete connector, the new `DELETE /v1/dev/connectors/<id>`, which removes its accounts as Remove does (#14).
- No migration.

## 0.37.0 (2026-11-16)

- The developer portal shows a person only the connectors they defined (D233): `GET /v1/dev/connectors` lists only the caller's, and `GET /v1/dev/connectors/<id>` answers someone else's with 404 `not_found`. The web portal's list is Your connectors, without makers' names (#8).
- People says where each way stands: each line starts with an arrow (you share, they share) and ends in Active, Waiting, Revoked, Expired or Ended; a way that is over keeps its kinds as dimmed tiles in place of "Nothing shared now", and Everyone shows both ways. Active comes first: on See yours and Share theirs active, waiting, then over; on Everyone those you share with now, then those who share with you now, then the rest (#9).
- No migration.

## 0.36.1 (2026-11-16)

- hono 4.13.16 and `@hono/node-server` 2.1.6, which fix seven advisories (six moderate, one low), among them `csrf()` letting hyperlink-auditing requests through and RegExpRouter skipping wildcard middleware for some paths (#5).
- No migration.

## 0.36.0 (2026-11-15)

- Custom connectors are part of the app (D232): Add a connector ends with Custom connector, which opens the developer portal, and the portal keeps the app's navigation. Saving a connector from the form checks it and keeps it at once, with no sign-in on the way; its maker then connects an account as any connector is connected, which is what tries its sign-in. `/v1/dev/form/save` no longer takes a key to try and no longer redirects to the provider.
- The phone apps connect a custom connector by its ID through `/auth/mobile/connections`, for its maker only. Its tokens are kept and locked (Advanced protection) exactly as a built-in connector's are.
- No migration.

## 0.35.1 (2026-11-13)

- A custom connector's run that waits for its developer's approval can be approved on the web and the phones: its request is named after the connector, with the account's own slug, and `GET /v1/templates/<ref>` serves its contract to the people who may use the connector. The public catalog still carries no custom connector.
- Tests, examples and docs use made-up people (#332).
- No migration.

## 0.35.0 (2026-11-11)

- An agent signing in on a browser that is not one of the person's devices, with their accounts locked, is approved on a phone (D231): the consent page shows two digits and pushes a time-sensitive `agent_sign_in` to their phones; on a phone it also offers Open Embassys app. The phone types the digits and hands the account keys to the page, which finishes the sign-in. New routes `/v1/keys/sign-in` and `/v1/keys/sign-in/answer`. The phone apps approve it from a release that knows the `agent_sign_in` target; until then the passkey still works.
- Migration 0040 (`sign_in_asks`).

## 0.34.0 (2026-11-11)

- An ask to join (D206) is pushed to the person's phones as a time-sensitive `device_join` notification that opens Advanced protection (D230), all but the phone asking; it clears once the ask is approved, declined, replaced or runs out. The phone apps open it from a release that knows the `advanced_protection` target; older ones show the text and open Home.
- No migration.

## 0.33.0 (2026-11-10)

- Email codes are eight letters and digits (D226), from an alphabet without look-alikes; typed codes may be lowercase or have spaces or dashes. Authenticator and backup codes stay six digits. A server sending mail through central needs a central that accepts them.
- A password change or reset signs the account's assistants out (D227): their tokens end and they sign in again; consents and permissions stay.
- Signing out clears the browser's sessionStorage and localStorage (D228).
- The key that signs access and ID tokens rotates every 90 days, with 30 days' grace (D229).
- No migration.

## 0.32.2 (2026-11-10)

- First sign-in links and admin invite links work for 24 hours, not 7 days (D225). No migration.

## 0.32.1 (2026-11-09)

- The developer portal's API key fields suggest Acme's token, not Cloudflare's, as the form's other placeholders do. No migration.

## 0.32.0 (2026-11-09)

- API key connectors in the developer portal's form (D224): the sign-in is OAuth 2 or an API key (what it is called, how to make one, where it is sent and a key to try it with). Saving tries the key and only a key that works saves the connector, then connects your account with it; its page takes a key to connect again. An API can send headers on every call (such as `Notion-Version`) and mark operations that are no GET but only read (such as Notion's search), and an authorize address's own query (`?owner=user`) goes with every sign-in. No migration.

## 0.31.0 (2026-11-09)

- A phone app's own key is a device (D223): a device for Advanced protection can be a key a phone app keeps in its secure storage behind Face ID (`kind: "app"` on `POST /v1/keys/root`, `/v1/keys/devices` and `/v1/keys/join`), not only a browser's passkey; the root still vouches for it, so it joins only with the secret key or a device's approval and code. `GET /v1/keys` gives each device's `kind`. Migration 0039.

## 0.30.1 (2026-11-09)

- The developer portal is reached from Home (D222): Developers leaves the app's places, Home has a Developers section with one row to the portal for someone who has saved a connector, and the portal's own pages have Home as their only place, in the sidebar and in a phone's bar.

## 0.30.0 (2026-11-09)

- The developer portal's first version (D221): **Developers** lists every connector on the server, with **New connector**; anyone reads how one is made, and only its maker connects and uses it. A connector is defined in a form: its name after your username (never one of the server's own services), its OAuth 2 sign-in, its APIs' OpenAPI documents and the rule template (its tools, in YAML). Saving checks the name, the documents and the template, each problem at its field and the template's line, then tries the sign-in with the provider; only a sign-in that works saves it. The open guide to writing one is at `/developers/guide`. Review, asking for it and invited testers are out until review returns. An API key connector is still published as a file, named after your username. Developers is among the places once you have saved a connector. No migration.

## 0.29.0 (2026-11-09)

- A new design language (D216 to D220): the logo's b is the agent's arch; the web app has a flat neutral ground, solid groups, ink for text and the main action, the system font, and a Mac-style sidebar on wide screens; people are squircles, agents a pink arch with blinking eyes, connectors neutral tiles and permissions tickets; strong colour marks state only (red for a deadline, lime for where you are). The MCP card follows, its emails, tasks and records laid out like the native apps. A request's page has a short title ("Your email"), the agent's words in a bubble and an **Asked by** row. The developer pages, the consent page and the server's own pages follow too. No migration.

## 0.28.1 (2026-11-08)

- The developer portal's pages: a suspended connector's page shows no sign-in or tools, where it showed an empty OAuth 2 form whatever its sign-in; a suspension reason's full stop is not doubled; the way back to Developers is the app's back link, and the review page has a heading; and Home and Connected accounts name a custom connector's account by its title, not "Data · Data".

## 0.28.0 (2026-11-08)

- Custom connectors (D208 to D215): anyone signed in can connect a service of their own without writing code, once the admin turns **Custom connectors** on (Server admin, Server, or `EMBASSY_CUSTOM_CONNECTORS` on a headless server). A connector file (`embassy.connector/1`, checked by `@embassys/connector-manifest`, now published) pins the service's OpenAPI document by SHA-256, signs in with OAuth 2 or an API key, and gives each tool one call, with CEL expressions for its parameters, records and release check. The developer portal (**Developers**, `/app/developers`, and `/v1/dev`) checks and publishes files; a private connector is its developer's alone, and up to three invited testers'. Assistants find, read and run custom actions with `find_actions`, `get_action` and `run_action`. A reviewer (an admin, or someone `EMBASSY_CUSTOM_CONNECTOR_REVIEWERS` names) approves a version for everyone or sends it back, and an admin can make an approved connector official, with tools of its own, or suspend it. Off by default; no migration. See [Write a custom connector](docs/write-a-custom-connector.md).
- The SDK gains `api_key` auth (`Connections.connectKey`, `POST /v1/connections/key`), and `oauth2Auth` a `tokenResponse` hook; its `extraParams` can no longer replace OAuth's own parameters.
- Locking connected accounts goes on (D202 to D207): approvals signed with a passkey give the holder's agents locked accounts (migration 0036); keys are deleted when the permission or agent they were given for ends; an agent asking another server sends a child key made for that server; servers pin each other's keys and sign their answers (migration 0037, **Trust new key** on the admin's Home); a device approves a new one with the code it shows (migration 0038); and **Get a new one** replaces the secret key, locking everything again to the new root.

## 0.27.1 (2026-11-07)

- The connection callback finishes after its page is gone: an account's **Reconnect** goes on to every service, where on a real server it stopped after the first, and "Account connected", with the prompt to add the account to permissions, shows after connecting, which it never did there.

## 0.27.0 (2026-11-07)

- Connected accounts can be locked with keys only the person's devices and approved agents hold (D198 to D201): a secret key, a root and devices (`@embassys/keys`, `/v1/keys`, migration 0033); locked accounts, whose tokens open only with an account key the server keeps locked to the root and to each agent allowed to use it (migration 0034); and in the web app, **Advanced protection** on Your account, which locks the accounts with this browser's passkey, and **Connect with passkey** on an agent's sign-in, which hands the agent its keys (migration 0035). Locking is opt-in.
- An account page's **Reconnect** brings back every service of the sign-in that is not connected, one after another, where it connected only that page's service.
- Deleting an account (one's own, by an admin or by the guest cleanup) revokes its connected accounts at the provider first, as Remove does, where Google kept listing the app.
- A tool call that has not succeeded carries its fields in its text too, as a succeeded one does, so a client that keeps `structuredContent` for its card still gives the model `approve_url` and `request_id`.
- Dependencies with security advisories updated: `dompurify` 3.4.17, and `zod`, `undici`, `fast-uri` and `esbuild` lifted to fixed versions through `overrides`.

## 0.26.0 (2026-11-06)

- Each assistant sign-in gets its own key pair (D198), the first step towards connected accounts locked with keys only the person's devices and approved agents hold: the public half is kept in `agent_keys` (migration 0032 on D1 and Postgres), the private half, sealed, rides in the access token's `agent_key` claim and the refresh token. Nothing uses the key yet.
- A request to send email or add an event shows its owner the message or event approving sends or adds: `RequestOut.first_write`, Embassy's own and the owner's alone, is the write the request holds, and the request page draws it (To, Subject and Message, or the event in its day). Until now the page showed only the recipient, or "Added when you approve".
- A request to add text to a Google Doc shows the text and links the document: the page read `text` and `document_id`, where `write_doc` sends `content` and `document`.
- The MCP prompt to open a request no longer names the product: "Approve this request" and "Confirm this write", in place of "… in Embassy" on a server branded otherwise.

## 0.25.0 (2026-11-06)

- Google asks for the narrowest scopes each tool needs (D197): `calendar.events.readonly`, `calendar.events.owned`, `drive.readonly` and `drive.file` replace `calendar.readonly`, `calendar.events` and `drive`. Events are added only on calendars the owner owns, and `write_doc` no longer comments on Google Docs. Accounts connected under the broader scopes keep working. A self-hoster updates the scopes on their Google project's Data access page.

## 0.24.1 (2026-11-03)

- A phone's bottom bar stays put while you scroll (D196): it no longer hides on scroll down, which on an iPhone made it disappear and reappear as Safari's own toolbar shrank and grew.

## 0.24.0 (2026-11-03)

- The pages before sign-in ask one thing at a time on a plain card (D194): the brand's wordmark over one frosted card on the sea, without the island. Sign-in asks for the email first, then the password, a code or a link, each step at its own `?step=` address; codes are six boxes with a new code after 30 seconds; the passkey is a button in the email field and the browser's autofill offers passkeys. An expired reset link offers a code. What each step sends is unchanged. `Island` and `ISLAND_SCRIPT` are gone.
- A server whose deployment names no brand leads with its name and address (D195): "Sign in to <server>" with the address under it, the address in the server chip, and a small "Runs on embassys" at the foot. A named brand keeps its wordmark.
- The holder sees a paused permission as paused: `GrantOut.paused_reason` and the access list's are given to the holder too, as Envoy gives them, without the owner's accounts.
- Home's **This week** names nobody: the total, share links, stopped uses and a bar a day (D180, amended).
- The MCP App card is one column on a card 600 pixels wide or less, and its buttons and steps line up with the status text (D193).

## 0.23.1 (2026-11-03)

- Google and Apple sign-in set with `EMBASSY_SIGN_IN_GOOGLE_*` and `EMBASSY_SIGN_IN_APPLE_*` now reach the server: `settingsFromEnv` handed them under the row's `social`, which `createEmbassy` doesn't read, so a headless server offered neither, and one with no other way in didn't start.

## 0.23.0 (2026-11-02)

- Sign in with Google and with Apple (D190): each is the admin's own client, beside or instead of the OpenID Connect provider. Set them up on `/app/admin/sign-in`, or with `EMBASSY_SIGN_IN_GOOGLE_*` and `EMBASSY_SIGN_IN_APPLE_*` on a headless server, which can now do without the OpenID provider. D138's identity lock holds for every provider. `Accounts.linkSignIn` links a Google or Apple subject from code.
- Sign-in codes and sign-up by email (D191):
  - A six-digit code by email signs in and resets a forgotten password (`EMBASSY_SIGN_IN_CODES`).
  - Where anyone may join, a code or a password makes a new account, and a password works only once a code confirms the address.
  - Codes are limited per address, and the deployment's limiter is asked (`sign-in-email`).
  - New `hooks.beforeSignUp`, plus `security.checkPassword` with `breachedPasswordCheck`.
  - `EMBASSY_PASSWORD_SIGN_IN` turns on passwords for a headless server.
  - Central's `sign-in-code` mail template.
- Two-step sign-in and passkeys (D192):
  - An optional authenticator-app code, asked after a password, a code or a link, with ten backup codes. An admin can turn it off from People.
  - Passkeys can be added on the account page, and the sign-in page offers **Sign in with a passkey**.
  - Changes to how an account signs in need a sign-in in the last 15 minutes.
  - Migration 0031 adds `user.two_factor_enabled`, `two_factor` and `passkey`. `Account.twoStep` is new.
- The sign-in page asks for a reload when something in front of the server, such as a firewall's bot check, answers instead of Better Auth.
- A permission that covers no account (moved from another server before its owner connected the account again) asks its owner again, instead of answering that the agent is blocked.

## 0.22.0 (2026-11-02)

- Todoist tasks (D189): `@embassys/connector-todoist` serves `read_tasks` (open tasks in one project or all, optionally due by a date) and `write_task` (adds a task, confirmed by the owner) over the Todoist API with the server's own Todoist app, set up from the admin page's guide at `/app/admin/todoist` or with `EMBASSY_TODOIST_*` on a headless server. A read is approved per project. The SDK gains the `task` kind, the `tasks.list` and `tasks.create` contracts, `defineTasks`, and `scopeSeparator` on `oauth2Auth`. `apps/live` has `todoist-login` and `todoist-check`.
- A permission's page is headed by its kind of data (D188): the kind's tile and "Noor's email" in place of the sentence, the agent's words in two lines with More, and what it covers as labelled rows as on the phones (Dates, then Emails "sent to hello@embassys.ai"), with Results in the phones' words ("Shared as they are").

## 0.21.0 (2026-11-01)

- An agent is set per account and kind of data, and per person and kind of data (D187): on an agent's page, Your own data has one row per kind on each account ("Email · kai@example.com", "Calendar · kai@work.com") and Shared with you one row per person and kind ("Noor Aziz · Email · 2 permissions"), each Allowed, Ask me first or Blocked, covering every permission of it now and later, in place of a menu on each permission. Existing limits carry over at start, the most restrictive winning. New `GET /v1/credentials/{id}/data-access` and its two `PUT` routes; `PUT /v1/grants/{id}/assistants/{cred}` maps onto the person and kind on others' permissions and refuses own ones. Migration 0030 adds tables only.

## 0.20.1 (2026-11-01)

- Connecting one Google service connects only it: on an account that already had others (connected through Composio or brought from Envoy), a service the new consent does not cover is disconnected instead of showing as connected. The Android app's Disconnect, a `DELETE` with no body, is no longer refused 403 by the same-origin check: a request with a phone's session header skips it.
- Web fixes after 0.20.0: Activity no longer widens the page on a phone with many kinds of data, a use's time stays on one line, People's search fits beside Sort, the phone bottom bar is nearly opaque, and "1 stopped" never breaks.

## 0.20.0 (2026-11-01)

- One person page, beside People on a wide screen (D186): a person's page reads the same from either side (This week as on Home, Sees yours and Shares with you in one-line rows with what waits dashed in each, End everything, then Block and what ended), and from 1100 pixels wide People and the person sit side by side.
- A phone's places in a bottom bar, and the server chip (D185): on a phone Home, People and Activity sit in a bar at the bottom that moves away while you scroll down; the server in use is a chip at the top left with its mark (the deployment's icon, else Embassy's app icon) and a menu of servers, which left the account menu.
- People (D184): You share and Shared with you are one place, `/app/people`, a row per person with a tile per kind of data each way (dashed while asked for, an amber dot when it ends soon, a pen when it acts), a switch for one side, a search for a person or a kind, and A to Z or by latest use. The old addresses open it; `links.access` points there.
- Phone rows wrap, and uses name the person (D183): on a narrow list, what sat at a row's right (Decide by, Allowed, Review, a state) moves under the text; a use reads "What Max looked at"; an agent's page groups what others share by person; on a phone Admin is Server admin in the account menu; one wording ("When you’re busy", "Never used").

## 0.19.0 (2026-11-01, not published: it ships in 0.20.0)

- Connectors and Agents open from Home only (D182): the account menu no longer links to them, and Home's cards show See all only when the page lists more than the card. A search of days alone names its days in `search.summary` ("received 26 Oct – 1 Nov") and on the web ("Emails received **26 Oct – 1 Nov**").
- Claude and ChatGPT agents show their makers' marks (D180): an agent from Anthropic or OpenAI is drawn with the Claude Spark or the ChatGPT Blossom on a white disc wherever the web app shows an agent. The brand comes from a request's `agent_maker` or the host of the agent's client ID, never from its chosen name; any other agent keeps its face.

## 0.18.0 (2026-10-31)

- Outlook mail and calendar (D181): `@embassys/connector-microsoft` serves `read_calendar`, `write_calendar`, `read_email` and `send_email` over Microsoft Graph with the server's own Microsoft Entra app, for work, school and personal accounts, set up from the admin page's guide at `/app/admin/microsoft` or with `EMBASSY_MICROSOFT_*` on a headless server. The catalog offers Envoy's `microsoft_outlook` and a new `microsoft_outlook_calendar`. The SDK's `oauth2Auth` takes `tokenUrl` from the settings and `refreshParams`, and `defineEmail` takes `attachmentSizes: 'at_most'`. The live run checks Outlook with `LIVE_MICROSOFT_*`.

## 0.17.0 (2026-10-31)

- The app after real use (D180): dark mode is flat (one dark colour, solid cards, brighter grey text, a clear amber). List rows keep their width with the status leading the second line, and a person's permissions read on one line with the address in bold ("Emails from **hello@embassys.ai**"). A permission's Account row is Connector, with the provider's mark, and no longer says "Only sooner" or "Only less". Activity says Theirs for what your agents used and names a filter on one chip with ✕. Connectors lead with their email; agents say only where they are blocked; an agent's updates are under Details for support. Home says how many times your data was used and by whom, and "Decide by" each deadline. Every page but Home has one width.
- Requests and permissions for an email search carry `search`, the search in plain words (`SearchWords`), so the apps show "Emails sent to hello@embassys.ai" instead of the Lucene text.

## 0.16.0 (2026-10-31)

- The web app's request page is one card in the redesign: the person as the subject, their agent's words, what they would get with Ends, Includes, Check each result first and Preview as rows, and Refuse or Approve. Access ends when asked, a week, tomorrow, just once or another date, never later than asked (D166); who else sees it is one line under the card (D167).
- You share is one list of people in the redesign: what each can see, when their agent last used it and one status, with chips by kind of data and ended people folded away. A person's page lists what waits from them, what they can see, and End all of their access at the foot. Share links are reached from Your account (D168).
- Shared with you is one list in the redesign: requests waiting for others, then the people who share with you with chips by kind of data and one status each. Your own accounts stay on Home and Connectors, and links you saved open from Your account (D169). A person's page warns when something of theirs ends within two days, with Ask for longer.
- A permission's page is one card in the redesign, without tabs: the person, Ends, Includes, the account and Check each result first as rows; your agents each with a menu of Allowed, Ask me first and Blocked; the last three uses; and the end at the foot. Something you use that ends within two days says so, with Ask for longer (D170).
- Connectors and Agents are two pages in the redesign, each in the account menu. Connectors has a row per sign-in that opens its page, where Disconnect and Refresh details now are; Agents lists your agents, where you limited each, and the address to connect another (D171).
- A connector's page shows its sign-in: what it gives, who sees it, its activity and one Disconnect at the foot. An agent's page sets it to Allowed, Ask me first or Blocked on every permission you hold, your own data first (D172).
- Activity is one list of uses by day in the redesign, of your data or of what you used, with chips for stopped uses and each kind of data and Find a person. A use's page says what happened and, for a stop, why nothing was shared and how to change what they can see (D173).
- Your account is a card for who you are, then a row per setting: your agents, share links, blocked people, password, other servers, and Delete your account at the foot. Your name, the password and who you blocked open in dialogs (D174).
- Server admin opens on an overview: the server, what needs an admin (people waiting to join, an update) and a row per setting, each opening its page. People (`/app/admin/people`) lists who waits for approval first, a menu a person, Invite someone in a dialog and Approve new people under Joining (D175).
- A result to check and a write to confirm are laid out as a request: who is waiting, what they would get or what their agent would do, shown at once, the permission it comes under, and Don't send or Send by the deadline (D176).
- Your own agent's request names the agent in place of a person, with Allow. An assistant's consent page shows what a connected agent can do, with Cancel and Connect and Not you? for another account, and someone waiting for an admin's approval sees who approves (D177).
- Servers update by themselves and from the admin page (D179): a button's copy runs Update Embassy every day unless its repository variable `EMBASSY_AUTO_UPDATE` is `false`, and while a release is out the Updates section's **Update now** opens the page that starts the update (the copy's workflow, Render's service page, the Cloud Shell link or the CloudFormation stack). New: `createEmbassy`'s `update` option, `copyUpdate` and `githubRepository`, `EMBASSY_UPDATE_URL` and `EMBASSY_UPDATE_STEPS`, and `updates.action` in `GET /v1/admin`. Render, the Cloud Shell link and the AWS template build the new `release` branch, which holds only releases. Copies made before this release keep the weekly, opt-in workflow until their owner copies `.github/workflows/update.yml` over: an update never changes workflow files. Migrations only add from 0030 on, so the previous release runs on the new schema.
- A deploy secret page (`site/deploy-secret.html`, on GitHub Pages) makes a random `EMBASSY_SECRET` in the browser to paste into a deploy button's form; the README, the Deploy to Cloudflare button and the Deploy with Vercel button's form link it (D178).
- The deploy secret is made or checked while deploying (D178): Render generates it and the Cloud Run script makes one when you press Enter; Vercel's and Netlify's builds fail when it is shorter than 32 characters or looks typed, saying where to fix it, instead of the server refusing it after the deploy. The Docker Compose guide generates it with one line.
- Server admin's Server page shows Listing on Embassys first, above the server's own settings.

## 0.15.0 (2026-10-30)

- The web app's redesign, first part: it says connectors and agents (D163) and Shared with you (D164); calendars and locations are seen and email and documents read; access ending soon is amber and a request's deadline red; empty lists are a soft well with their first step. Home leads with this week's use, then accounts to sign in to again and Needs you (with people waiting to join, for an admin), then Connectors and Agents side by side.
- The admin connects the server to Embassys without copying a key: Connect to Embassys on the Server page sends them to central to sign in or sign up and press Allow, and the server trades central's code with its PKCE verifier for the API key and registers (D165). New: `POST /v1/admin/federation/connect` and `POST /v1/admin/federation/connect/finish`, `go` in an admin result, and `pkce`, `connectUrl` and `exchangeConnectCode` in `@embassys/central`. Pasting a key stays, under Use an API key. Needs a central with `POST /v1/connect/token` (Envoy #389).

## 0.14.0 (2026-10-29)

- Public or Private and whether new people wait for approval are set on the admin page's Server page only, and waiting or declined people show under People with Approve and Decline. Central's `PUT /federation/v1/admin/settings` still answers but changes nothing, so D149's notices are no longer made. A headless server reads `EMBASSY_CENTRAL_PUBLIC` and `EMBASSY_SIGNUP_APPROVAL`. New: `POST /v1/admin/federation/public/on|off`, `POST /v1/admin/federation/approval/on|off`, `POST /v1/admin/people/{id}/approve|decline`, and `federationSettings` and each person's `approval` in `GET /v1/admin` (D162).
- Admins hear of central's changes by email (`settings_changed`) and on Home until they dismiss them: `notifications.openFor` in storage, `GET /v1/admin/notices` and `POST /v1/admin/notices/{id}/dismiss` (D161). Activity names a live share link by its label.
- A person deletes their own account from the web app (D159), and an assistant's page lists its live MCP event subscriptions with Stop: `GET /v1/credentials/{id}/subscriptions`, `DELETE /v1/credentials/{id}/subscriptions/{subscription_id}` and `mcpSubscriptions.list` in storage (D160).
- A NUL character in a request is the caller's error: 422 `schema_validation_failed` naming the field, or 400 `invalid_request` when Postgres refuses it, never 500.
- The web app: Server admin in five pages with switches and one Save each; one row per sign-in with its services (D156); password, privacy and terms as app pages (D157) and share links in both views of You share (D158); one way to write times, "stopped" for refused uses and details for support folded away; fixes from the page-by-page review.

## 0.13.0 (2026-10-27)

- A person can turn on "Ask before my assistants use my data" on their account page: their own assistants' requests then wait for their approval, as other people's do, instead of being approved at once. Every storage backend gains `user.require_own_agent_approval` (migration 0029); `GET` and `PATCH /v1/me` carry `require_own_agent_approval`; `AccountRecord`, `ProfileChange` and the core's `Person` gain `requireOwnAgentApproval` (D150).
- Connectors for another provider of email, calendar or documents implement one interface per kind: `@embassys/connector-sdk` gains `defineEmail`, `defineCalendar` and `defineDocs`, which build the tools and do the checks every provider of a kind must do the same way. Google's Gmail, Calendar and Docs use them with no change in behaviour (D153).
- A connector's own kinds, capabilities, services and contracts are added to the catalog the server serves, so the apps name them and draw their results (D154).
- If no connector serves a capability, a request for it is refused with `not_connected` at once, for anyone's assistant, not only your own (D155).
- `POST /setup` takes `serverName` and `username` (both optional), and `/app/api/setup` answers admins with `email_set_up`.
- The web app: a refreshed look (lit sea, frosted cards, a slate accent and tap feedback); the server's name and address and Admin in the header; one sign-in page that a signed-out visitor is sent to from every place; and an admin's Home lists what is left to set up.

## 0.12.0 (2026-10-27)

- Every server serves its handshake at `/.well-known/embassys-tenant`, with an empty `name`, no keys and `accepts_external` false until it joins a federation, so the phone and web apps can add it by its address. Other servers and central still refuse a handshake with no name (D151).
- The web app uses other Embassy servers: **Use another server** adds one by its address, the browser signs in on that server's own pages and calls its API with a short web session (1 hour after last use, 12 hours at most), and each page's CSP allows exactly the servers that browser added. `/auth/mobile/start` takes `platform: "web"` with `web_app`; a server lets only the web apps its deployment names do this (`clients.webApps`, Embassys' web apps by default, `[]` for none) and answers them with CORS on the paths the web app calls, never with credentials (D152).

## 0.11.0 (2026-10-26)

- When central changes the server's Public or Private or its sign-up approval, every admin is told: a `server_settings_changed` notification saying what changed, and a `central changed settings` log line. `NotificationKind` gains `server_settings_changed`; `Notifier` gains `settingsChanged` (D149).

## 0.10.0 (2026-10-26)

- Share links allow at most 100 uses, and one when none is given (`max_uses` null or left out), where they were unlimited. Each use tells the link's owner at once: a `share_link_used` notification, a quiet notice on their phones. `NotificationKind` gains `share_link_used`; `ShareLinksOptions` takes `used` (D148).

## 0.9.0 (2026-10-26)

- A button's copy updates itself: the Update Embassy workflow (`.github/workflows/update.yml`, `scripts/update.ts`) applies the changes up to the latest release and pushes them, on demand or weekly with `EMBASSY_AUTO_UPDATE`. The admin page's Updates section compares the server with central's latest and minimum (`CentralClient.versions`). A server central lists as `outdated` is refused by other servers (`tenant_outdated`, `server_outdated`); `TenantStatus` gains `outdated` (D147).

## 0.8.0 (2026-10-26)

- When the owner approves each new person on central's portal, an account made by an invitation or the admin's provider waits until they approve it: no sign-in, phone or MCP until then (`account_pending_approval`), and the portal's Approve and Decline work. Every storage backend gains `user.approval` and `accounts.setApproval` (migration 0028) (D146).

## 0.7.0 (2026-10-26)

- A server without Apple or Google keys of its own pushes through central's relay again, which alone holds Embassys' keys: the phone's token goes to central at registration and the server keeps central's handle. Installs that registered their own token since 0.5.0 register again when their app opens. A deployment's own keys still push straight. `@embassys/central` has `registerDevice`, `forgetDevice` and `sendPush` again (D145).

## 0.6.0 (2026-10-26)

- People block someone here, someone on another server, or a whole server: `GET`/`POST /v1/blocks`, `DELETE /v1/blocks/{user_id}`, `GET`/`POST /v1/blocks/servers`, `DELETE /v1/blocks/servers/{server}`. A block stops requests both ways and ends what was between them; the web app offers Block on a person's page and lists blocks on Your account. Every storage backend gains `blocks` (migration 0027) (D144).
- `POST /v1/reports` reports a person, a server or a request's other person to Embassys through central (`CentralClient.report`), with the reporter as a keyed hash; central reads account counts at `GET /federation/v1/admin/stats` (D144).

## 0.5.1 (2026-10-26)

- `/mcp` refuses an access token whose account was deleted, at once, rather than until it expires; `McpAuthOptions` takes `exists`.
- An optional token for the scheduled job's route: with `jobsToken` (`EMBASSY_JOBS_TOKEN`), `/jobs/run` answers 401 `jobs_token_required` unless the caller sends it as a bearer token; the Node server's timer and `run-jobs` send it.
- Docs: where the deploy secret is kept on each host, and what joining central lets it see.

## 0.5.0 (2026-10-25)

- Every server pushes straight to Apple and Google, not through central's relay: `push` in `createEmbassy`'s options, or `EMBASSY_APNS_TEAM_ID`, `EMBASSY_APNS_KEY_ID`, `EMBASSY_APNS_PRIVATE_KEY`, `EMBASSY_FCM_PROJECT_ID`, `EMBASSY_FCM_CLIENT_EMAIL` and `EMBASSY_FCM_PRIVATE_KEY`. Apple needs the new `platform.http2Fetch`; `@embassys/runtime-node` exports `http2Fetch` and `startPostgresEmbassy` passes it. Phones register their own token with the server; one still holding a relay handle registers again. Breaking: `@embassys/central` no longer has `registerDevice`, `forgetDevice` or `sendPush`, nor the `DeviceRegistration`, `PushPlatform`, `PushResult` and `SealedPush` types (D143).
- Someone else's location is shared for a week at most (`approval.maxDays` in `@embassys/connector-sdk`, 7 on `read_location`), and `POST /v1/grants/{id}/end-quietly` lets an owner end a permission without telling the holder; the web app offers End quietly (D141).
- Each request carries `agent_maker`, who makes the asking assistant, from where the server reached it; the request page names the company that will see what is shared and says ending access keeps copies. `accounts.clientRedirects` is new on every storage backend (D142).

## 0.4.1 (2026-10-25)

- An earlier card's address (`ui://embassys/request-<hash>.html`), which a host such as ChatGPT keeps from a cached tool list, answers the current card instead of "not found", so the card no longer stays a grey box until the connector is refreshed (D140).

## 0.4.0 (2026-10-24)

Security fixes.

- Every request body is capped before anything reads it: 64 KiB, 2 MiB on `/mcp`, `/v1` and federation; over it answers 413 `body_too_large` (D130).
- A call from another server asks the limiter first (`LimitedCall` kind `federation`), and the `email` call names the asker's server (D131).
- Client registration is off by default (`assistants.registration`, `EMBASSY_ASSISTANT_REGISTRATION`); a metadata document's client is stored only after sign-in; trusted assistants get their own fetch budget; unused clients are swept after a day (D132).
- Nothing is stored for a sign-in or a call from another server until it can be someone's: the phone start is sealed into its state, provider sign-in state is a cookie, unused stand-ins are swept (D133).
- Limits are per account, never per client address: `edge`, `auth` and `v1` no longer carry `ip`; failed passwords pause one account's password sign-in (D134).
- Held calls check after 1, 2 and 4 seconds, then every 5, and ask the limiter first (`LimitedCall` kind `wait`); `scale.decisions` (`announce`, `waitFor`) lets a deployment wake them; the `pollMs` options are gone (D135).
- A server without a limiter of its own counts with a default one in the database, whose numbers are settings (`limits`, `EMBASSY_LIMIT_*`); new `LimitedCall` kind `webhook`; request emails 5 and pushes 20 an hour about one asker (were 3 and 3); migration 0026 (D136).
- A phone's sign-in link signs nobody out; the sign-in page offers Continue as the signed-in person or another account (D137).
- After the first provider sign-in, only that subject signs in to the account (`identity_link_required`) (D138).
- Requests show who asks as the server checked it: the sign-in address for someone here, `handle@server` for someone on another server, in the email, the push and the request page (`GET /app/api/requests/:id/asker`); central's `request` template gets `asker_address` and `asker_server` (D139).
- The directory's key cache keeps at most 10,000 names; Google calendar and event ids are checked.

## 0.3.0 (2026-10-23)

- Guests get their own request email (`guest_request`): who asked, by their verified address, a link that opens the request, a decline link that works without signing in, and a one-click opt-out (all requests, or one asker's) with `List-Unsubscribe` (D129). A blocked address is answered as an unknown one and is never emailed.
- Guests who never sign in are deleted `timing.guestRetentionDays` (30) after their last request lapsed; the audit trail stays.
- An assistant asking a guest is told they have no account yet and were emailed (`owner_status: "invited"`).
- `clients.mobileApps[].storeUrl` gives the app links in guest emails.

## 0.2.0 (2026-10-23)

- Assistant sign-in and consent: an assistant's sign-in goes on to consent when the provider is the only way in (#153); the consent page says who is signed in and offers "Use another account" (#154), which comes back to the assistant through a provider's logout that returns only to its registered address (#156); an assistant allowed before goes straight back unless it asks for consent with `prompt=consent` (D125); public clients with only loopback redirects register as native apps (#155).
- Only an account the guest hook added is a guest and gets first sign-in links (D124).
- Stored-data errors are logged apart from request validation; every app page is in `AppLinks`; with no brand favicon the server shows a neutral mark, and Embassys' is `EMBASSYS_FAVICON` (#161).
- Connector bindings are typed options (`listBinding`, `choiceBinding`, `context.binding`) (D127).
- The shared SQL is type-checked against Postgres's query builder, and each backend's schema is checked against it (D128).

## 0.1.0 (2026-10-23)

The first published version (`dc6f47f`): everything from the start of the repository (2026-10-17).

### Open source

- Licensed under Apache-2.0 (D85), with a security policy, contribution guide and a GitHub Actions check that runs once the repository is public.
- `pnpm dev:init` prepares a checkout for `pnpm dev`; the README has a quickstart for strangers.
- The live run's password-manager references are no longer committed: `.env.live.example` lists the names, and maintainers keep their own copy.

### Packages

- Eighteen packages are public at version 0.1.0 and install outside the workspace: `@embassys/server`, `@embassys/runtime-node`, `@embassys/web`, the storage, connector, core, auth, MCP, central, mail, card, design and contracts packages, each built to JavaScript with declarations in `dist/` (D122). `bash scripts/pack.sh` packs them into tarballs, and `scripts/check.sh` installs those in a throwaway project and uses them.
- Every package is in the `@embassys` scope, renamed from `@embassy` (`@embassys/server` and the rest, private ones too), and the tarballs are `embassys-<name>-<version>.tgz`. The public packages name GitHub Packages as their registry, and `scripts/publish.sh` publishes them at the root version, refusing a dirty tree, a HEAD not on `origin/main` or a version already published; `--dry-run` builds and packs without uploading (D126). Cookie names, `EMBASSY_*` variables, database names and cache keys are unchanged.
- What an integrator imports is a listed subpath, never a source path: `@embassys/server/catalog`, `@embassys/server/client-contract`, `@embassys/server/testing` (now with `Browser`, `setUp`, `linkOf` and the other helpers the server's tests use) and `@embassys/storage-postgres/migrations`; every entry names what it exports (D123).

### Product: Envoy's, on a server you run

- Several people on one server, each connecting their own accounts; assistants ask other people for data, and they approve, narrow or deny, with confirmed writes, Allowed / Ask me / Blocked per assistant, ending sooner and asking for longer (D22, D42).
- Asking people on other servers through Embassys central (D50), push notifications to Envoy's phone apps (D59), MCP events (D60), share links, saved links and private nicknames (D71).
- Envoy's client API at `/v1` (D28), Envoy's web app at `/app` on React 19 and TanStack Start (D40), and Envoy's MCP App card and skill.
- The web app is one copy with a brand: a deployment's own build names its brand, adds places to the header and builds its pages on `@embassys/web/app` (D69, D89); the server and the app share types from `@embassys/contracts` (D90). A deployment's code can give the server a brand's name, which the web app and the MCP card both take (D100).
- The MCP server's tools are one module each, its results pure functions and its wire identifiers in one file; its skill names only the tools the connectors offer (D101), and one set of app links feeds the MCP server, sign-in and the federation handshake (D99).
- Google Calendar, Gmail and Google Docs with the server's own OAuth client, several accounts per person (D13), and a phone's location and calendar, encrypted to the asking assistant (D19).
- Kept results, the owner's check of each read, held writes and attachments, and Envoy's audit trail (D37, D45, D46, D55, D56).

### Sign-in and setup

- One deploy secret wrapping a data key; setup, people, invites, Google, email and the server's address on the admin page (D20). A data key's root key may come from a key service (D83).
- Password accounts by invite, sign-in links by email (D72), and any OpenID Connect provider with invite-only or open sign-up (D62); phone apps sign in through the server (D52).
- Headless mode, with every setting from the environment (D66), and hooks for a deployment's own sign-in and sign-out, rate limits, cache, health and paused services (D61, D76 to D82).

### Deploy

- Buttons for Cloudflare Workers with D1 (D14, which needs Workers Paid: D73), Vercel with Neon (D21), Netlify with Netlify Database (D23), and Render with the Docker image (D24); Docker Compose for a server of your own.
- Google Cloud Run from Cloud Shell with Cloud SQL (D75), AWS Lambda Web Functions on an Aurora express cluster (D33), and an AWS CDK app with ECS Fargate and RDS for a hosted service (D63).
- Requests run the scheduled job, so no host scheduler is needed (D30).

### Testing

- Every storage backend passes one contract suite; protocol test vectors from Envoy's Python implementation; cards and the web app checked in Chromium.
- An on-demand end-to-end run over a feature, provider and client matrix, with Claude Code and the Codex CLI as clients (D11, D17), and a check in the real claude.ai and ChatGPT apps.
