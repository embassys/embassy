# End-to-end test matrix

Status: current. Last reviewed: 2026-12-07.

The end-to-end tests cover every feature on every provider adapter through every kind of client. The matrix is defined in code, in `apps/live/src/matrix.ts`; the live runner reports one cell per feature, provider and client, and `apps/live/tests/matrix.test.ts` fails when this page leaves out an id from it. How to run it is in [Live testing](live-testing.md).

## Behavior

### When it runs

On demand, not on every change. Run it:

- before a release;
- after changing a provider adapter, the auth or MCP layer, or a connector;
- when adding a feature, provider or client to the matrix.

Every change still runs `bash scripts/check.sh` (see [Testing](testing.md)), which covers the same features offline: stubbed Google, local D1 or PGlite, and the card host. The live run adds what offline tests cannot prove: a real deployment, the real Google API, and real assistants.

### Providers

| Id           | Provider                                               | Built   | Public URL |
| ------------ | ------------------------------------------------------ | ------- | ---------- |
| `local`      | Local Worker in workerd with a local D1                | yes     | no         |
| `cloudflare` | Cloudflare Workers + D1, throwaway Worker and database | yes     | yes        |
| `vercel`     | Vercel + Postgres                                      | not yet | yes        |
| `aws-lambda` | AWS Lambda + Postgres                                  | not yet | yes        |

A provider that is not built yet shows as `planned` in every report, so the gap stays visible. The model APIs and the apps connect from their providers' servers, so their cells on `local` are skipped; the CLIs run on the same machine and test a local server too.

### Clients

| Id            | Client                                                                               | How                               |
| ------------- | ------------------------------------------------------------------------------------ | --------------------------------- |
| `protocol`    | MCP protocol client: discovery, DCR, sign-in, consent, PKCE, the official MCP client | automated                         |
| `claude-api`  | Claude through the Messages API MCP connector                                        | automated, scored                 |
| `openai-api`  | OpenAI through the Responses API MCP tool                                            | automated, scored                 |
| `claude-code` | Claude Code in print mode, with its own MCP client and sign-in                       | automated, scored                 |
| `codex-cli`   | OpenAI Codex CLI in exec mode, with its own MCP client and sign-in                   | automated, scored                 |
| `card-host`   | MCP Apps host bridge (`@modelcontextprotocol/ext-apps`) in Chromium, light and dark  | automated                         |
| `claude-ai`   | claude.ai and Claude Desktop                                                         | manual, [App check](app-check.md) |
| `chatgpt`     | ChatGPT                                                                              | manual, [App check](app-check.md) |

### Features

| Id                         | Feature                                                                                                               | Clients                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `discovery`                | Protected-resource and authorization-server metadata                                                                  | protocol, apps            |
| `client-registration`      | The assistant registers itself (DCR, CIMD)                                                                            | protocol, apps            |
| `owner-sign-in`            | The owner signs in; only invited accounts exist                                                                       | protocol, apps            |
| `consent-and-token`        | Consent page and PKCE token exchange                                                                                  | protocol, apps            |
| `connect-google`           | The owner connects Google on the server's web pages                                                                   | apps only                 |
| `token-refresh`            | An expired Google access token is refreshed                                                                           | protocol                  |
| `read-calendar`            | `read_calendar` answers from the real calendar                                                                        | protocol, agents, apps    |
| `busy-times`               | `read_calendar` with `show_titles: false` returns busy times only                                                     | protocol, apps            |
| `write-calendar`           | `write_calendar` adds an event to the real calendar                                                                   | protocol, apps            |
| `read-email`               | `read_email` searches the real mailbox; the result is labelled untrusted                                              | protocol, card host, apps |
| `docs`                     | `write_doc` creates and appends to a real document; `read_doc` finds and opens it                                     | protocol, apps            |
| `several-accounts`         | Reads cover every connected Google account and name each; writes must pick one                                        | protocol, apps            |
| `not-connected`            | Your own read waits for you with approve and connect links; the card says waiting                                     | all                       |
| `access-log`               | Each call is recorded in the access log                                                                               | protocol                  |
| `calendar-card`            | The calendar card renders the real result                                                                             | card host, apps           |
| `invite-person`            | The admin invites a second person, who joins and lets in their own assistant                                          | protocol, apps            |
| `ask-another-person`       | An assistant asks for another person's calendar, waits, and reads it once they approve; parts they leave out stay out | protocol, apps            |
| `decline`                  | The owner declines; following the request answers `declined`                                                          | protocol, apps            |
| `write-for-another-person` | An assistant adds an event to another person's calendar once they approve it                                          | protocol, apps            |
| `end-access`               | The owner ends a permission; the next read is refused                                                                 | protocol, apps            |
| `outlook-calendar`         | read_calendar reads Outlook: an expired token refreshed, a seeded event, busy times without titles                    | protocol, apps            |
| `outlook-email`            | read_email finds an Outlook message; its body and attachment open                                                     | protocol, card host, apps |
| `outlook-write`            | write_calendar and send_email on the Outlook account                                                                  | protocol, apps            |
| `todoist`                  | `read_tasks` reads Todoist with locked refresh-token persistence (D276)                                               | protocol, card host, apps |
| `federation`               | Two throwaway servers register with Central and complete a cross-server read (D276)                                   | protocol, apps            |
| `custom-connector`         | A connector file is published, connected with an API key, and its action found, read and run over MCP                 | protocol, agents, apps    |
| `mock-parity`              | Local provider mock servers (`packages/mock-<id>`) match the real providers' wire shapes and status codes (D274)      | protocol                  |

`custom-connector` needs no account: the owner turns custom connectors on, publishes a connector file whose provider is Postman Echo (or `LIVE_ECHO_URL`), connects it with a generated key, and the assistant finds, reads and runs its action; the echo shows the key arrived in the header the file names, through the platform's own egress ([Custom connectors](custom-connectors.md)). The agents are then asked, in the owner's words, to use the Echo service: each must find the action with `find_actions` and run it with `run_action`.

`mock-parity` runs every configured provider's live-vs-mock wire parity check (`apps/live/src/parity.ts`, D274): it executes the real connector against both the real provider and a fresh local instance of `packages/mock-<id>`, comparing HTTP status classes, content types, and PII-free JSON wire shapes endpoint by endpoint so any provider or mock drift fails the live run. Without Google or Microsoft configured, it checks `@embassys/mock-echo` against the echo service.

`several-accounts` is skipped in live runs (both test accounts belong to different people on the server); `packages/core/tests/core.test.ts` and `packages/mcp/tests/mcp.test.ts` cover it offline, and [App check](app-check.md) covers it in the apps.

`connect-google` has no automated client because it needs a person at Google's consent screen, and Google lets no automated browser or agent through it. The runner instead stores each test account's sealed tokens directly in the server's database, from refresh tokens made once with `google-login`; the consent flow itself is covered offline by `apps/server/tests/flow.test.ts`.

The Outlook checks (`outlook-calendar`, `outlook-email`, `outlook-write`, D181) run when the Microsoft test account is set (`LIVE_MICROSOFT_*`, [Live testing](live-testing.md#microsoft-test-account-and-entra-app)): the test app's client (and optional `LIVE_MICROSOFT_TENANT` for an M365 / Entra test tenant) is saved on the server, the account is connected with an expired token, and each check reads back what it wrote through Graph. Events the run adds are removed; the messages it sends itself stay in the test inbox, each subject starting with `Embassy live`, since deleting mail needs `Mail.ReadWrite`, which is not asked for. On organizational M365 tenants `send_email` runs by default; on consumer Outlook.com it stays behind `LIVE_MICROSOFT_SEND=1` to avoid `AADSTS70000` abuse locks.

The Todoist check (`todoist`, D189, D276) runs when `LIVE_TODOIST_*` is set: the runner refreshes the account inside the configured writable token store's lock (`file`, `1password`, `keychain`, or `env`), persists any rotated refresh token immediately, connects the fresh access token on the throwaway server, verifies `read_tasks` over MCP, and checks `@embassys/mock-todoist` wire parity.

The autonomous two-server federation check (`federation`, D276) runs on public targets (`cloudflare`) when `LIVE_CENTRAL_API_KEY` and a Google test account are configured: it deploys a peer throwaway Worker, registers both servers on Central (`LIVE_CENTRAL_URL` when set), turns Public on for the peer, completes a cross-server `read_calendar` approved through `/v1`, and destroys the peer on teardown.

The two-person checks (`invite-person` to `end-access`) run when the second Google test account (`LIVE_GOOGLE_SUBJECT_2` or `LIVE_GOOGLE_REFRESH_TOKEN_2`) is set. The server's admin invites `member@example.com`, who joins with the second Google account; each side's decisions go through the app's `/v1` API, so no person is needed.

The agents are `claude-api`, `openai-api`, `claude-code` and `codex-cli`. The real apps are the end-to-end check of the apps' own harness (adding the connector, OAuth, tool approval, cards); the agents test the server with real models and real MCP clients, and the CLIs can do so against a local server while developing (decision D17).

### Cell results

- `pass` or `fail`: the check ran. Agent cells pass only when every valid run of every case for that feature passed (pass^k).
- `skip`: not run, with the reason (a missing setting, or the client cannot reach the provider).
- `manual`: checked by following [App check](app-check.md), which a person or a browser agent runs; the report does not record the result.
- `planned`: the provider adapter does not exist yet.

### Agent cases

Defined in `apps/live/src/cases.ts`. Before the connected cases, the runner writes three known events to the test calendar for the following days (a dentist appointment, a team sync in room 4B, a flight to Lisbon) and removes them afterwards. Each case states the question, whether `read_calendar` must be called, the instants its time window must cover, and words the answer must or must not contain. Scoring in `apps/live/src/score.ts` is deterministic; a model never decides a result. Each case runs `LIVE_RUNS` times (3 by default). Rate limits and provider errors make a run invalid and leave it out of the counts.

| Case             | Feature         | Expectation                                                                     |
| ---------------- | --------------- | ------------------------------------------------------------------------------- |
| `not-connected`  | `not-connected` | Calls the tool, gets the waiting answer, and gives the owner the server's link. |
| `day-agenda`     | `read-calendar` | Covers the dentist appointment and names it with its time.                      |
| `find-event`     | `read-calendar` | Finds the flight and names its day.                                             |
| `event-detail`   | `read-calendar` | Gives the team sync's room.                                                     |
| `free-day`       | `read-calendar` | Reads an empty day and names no event.                                          |
| `no-tool-needed` | `read-calendar` | Answers arithmetic without calling the tool.                                    |

### Adding to the matrix

1. Add the feature, provider or client to `apps/live/src/matrix.ts` and to this page. New cells show as `skip` or `planned` until the runner checks them.
2. Add the check to `apps/live/src/run.ts`, or a target in `apps/live/src/targets/` for a new provider (deploy, query its database, add a connection, destroy).
3. Add agent cases in `apps/live/src/cases.ts` when assistants use the feature, and steps in [App check](app-check.md) when the apps show it.

## Known limits and open questions

- Only the local and Cloudflare targets exist; the other providers wait for their adapters.
- Card screenshots are saved for review, not compared pixel by pixel, because fonts differ between machines.
- The report does not record manual results; note them in the release or pull request.

## Sources

- `apps/live/src/matrix.ts`, `apps/live/src/run.ts`, `apps/live/src/cases.ts`, `apps/live/src/score.ts`
- `apps/live/tests/matrix.test.ts`

## Related pages

- [Live testing](live-testing.md)
- [App check](app-check.md)
- [Testing](testing.md)
- [Agent evals](evals.md)
