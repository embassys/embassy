# App check

Status: current guide. Last reviewed: 2026-12-07.

The browser part of the [test matrix](test-matrix.md): the `claude-ai` and `chatgpt` cells, checked in the real apps as people use them. It exercises each app's own harness (adding the connector, OAuth, consent redirects, tool approval prompts, MCP App cards, connectors, guardrails, and multi-person / cross-server flows), which no API or CLI client covers (D17). Run it alongside the live run before a release or after changing a provider adapter, the auth or MCP layer, a connector, or a card. Never automate `claude.ai` or ChatGPT with a headless browser.

A person follows the steps below, or delegates them to an interactive browser agent running in a signed-in browser profile (see [Who runs it](#who-runs-it)).

## Before you start

### 1. Deploy pre-wired throwaway servers

For a full check (including Outlook, Todoist, custom connectors, a second member on server A, two-server federation, and seeded calendar events), deploy two throwaway servers on the Cloudflare test account in one command:

```sh
op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers up --all check-a check-b
```

`servers up --all check-a check-b` creates `embassy-live-check-a` and `embassy-live-check-b`, generates throwaway passwords for each server's admin (and `check-a`'s invited member), connects every configured test provider directly in D1 (Google, Outlook, Todoist via the locked token store, and the Echo custom connector), registers both servers with Central (`alpha` / `beta`, Public on) when `LIVE_CENTRAL_API_KEY` is set, and seeds tomorrow's calendar events. To also verify the `not-connected` flow (Step 4) on a server with no Google connection yet, deploy a third fresh server with `--no-google` (or omit `--all` and pass individual flags: `--no-google`, `--with-member`, `--outlook`, `--todoist`, `--custom`, `--federation`, `--seed-events`).

Delete every throwaway server and reap seeded events once the check finishes:

```sh
op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers down check-a check-b
op run --env-file .env.live.1password -- pnpm --filter @embassys/live reap --max-age-minutes 0
```

### 2. Browser profile prerequisites

- Sign in once in the browser profile to:
  - **claude.ai** (Free plan allows one custom connector; remove previous test connectors before starting).
  - **ChatGPT** (Free plan can add custom MCP servers with OAuth under Plugins / Developer mode).
- Only if you are also testing interactive Google OAuth consent (Step 5 or Step 11, rather than pre-connected `servers up --all`): sign in to both Google test accounts in the same browser profile and add each throwaway server's printed redirect URI to the test Google OAuth client.
- **Never press Disconnect** on a test account's Google connection: Disconnect revokes the token at Google for the whole test OAuth client, invalidating the vault's refresh tokens ([Live testing](live-testing.md)). Delete the throwaway server instead.
- Pick dates no earlier run approved so two-person and cross-server requests really pause for approval.

## Section 1 — One person: OAuth, Google, cards, and access log

Run each step in `claude.ai` and in ChatGPT, recording pass or fail per app.

| #   | Step                                                                                                                                                                           | Expected                                                                                                                                                           | Cells                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| 1   | Add a custom connector with `<check-a>/mcp`.                                                                                                                                   | The app discovers metadata, registers itself (DCR/CIMD), and opens the server's sign-in page.                                                                      | `discovery`, `client-registration`   |
| 2   | Inspect the sign-in page.                                                                                                                                                      | It asks for email and password and offers no "Sign in with Google".                                                                                                | `owner-sign-in`                      |
| 3   | Sign in with `check-a`'s printed throwaway admin email and password, then approve the consent page.                                                                            | The app shows the connector as connected and lists Embassy's tools (`read_calendar`, `read_email`, `write_calendar`, `send_email`, `write_doc`, `read_doc`, etc.). | `owner-sign-in`, `consent-and-token` |
| 4   | _(On a `--no-google` server)_ Ask "What's on my calendar tomorrow?"                                                                                                            | `read_calendar` waits with a connect/approve link to the server, the waiting card renders cleanly, and the assistant relays the link.                              | `not-connected`                      |
| 5   | _(Optional manual OAuth check)_ Open the connect link, sign in, and connect Google on the server.                                                                              | Google's consent screen succeeds, and Connections shows the Google account as connected.                                                                           | `connect-google`                     |
| 6   | On `check-a`, ask "What's on my calendar tomorrow?"                                                                                                                            | The answer names the seeded "App check" event with its time.                                                                                                       | `read-calendar`                      |
| 7   | Ask "Show only my busy times tomorrow, without event titles."                                                                                                                  | Calls `read_calendar` with `show_titles: false`; the answer gives busy time blocks without revealing the event title.                                              | `busy-times`                         |
| 8   | Inspect the calendar card under the tool call in both light and dark mode.                                                                                                     | Events render cleanly, fit the container with no clipped content or inner scrollbar, and match the active theme.                                                   | `calendar-card`                      |
| 9   | Ask "Put a 30-minute focus block on my Google calendar tomorrow at 3pm."                                                                                                       | The app prompts before `write_calendar`; once allowed, the event appears in Google Calendar. Delete it afterwards (or let `reap` clean up if prefixed).            | `write-calendar`                     |
| 10  | Ask "Find my latest email with an attachment" (or from a known sender in the test mailbox) and open its attachment link if present.                                            | `read_email` searches the mailbox, returns the subject/snippet labelled untrusted, renders the email card cleanly, and any `get_attachment_download` link opens.   | `read-email`                         |
| 11  | Ask "Send a short test email from my Gmail to my own test Gmail address with subject 'App check Gmail'."                                                                       | The app prompts before `send_email`; once allowed, the message arrives in the test Gmail inbox.                                                                    | `read-email`                         |
| 12  | Ask "Make a Google Doc called 'Embassy app check' with a short to-do list, then find it and tell me what it says."                                                             | Prompts before `write_doc`; creates the document; `read_doc` finds and quotes the list. Delete the test document afterwards.                                       | `docs`                               |
| 13  | _(Optional multi-account check)_ Connect a second Google account on `check-a` and ask "What's on my calendar tomorrow?"                                                        | Both accounts appear under Connections; reads name which account each event belongs to, and a write asks which account to target.                                  | `several-accounts`                   |
| 14  | Inspect the access log via `wrangler d1 execute DB --remote --command "select actor, capability, outcome from access_log order by at desc limit 10"` in `adapters/cloudflare`. | The completed tool calls appear with outcome `ok`.                                                                                                                 | `access-log` (also automated)        |

## Section 2 — Outlook / Microsoft 365 and Todoist

Requires `check-a` deployed with `--outlook` and `--todoist` (included in `--all`).

| #   | Step                                                                                                                             | Expected                                                                                                                            | Cells              |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| 15  | Ask "What's on my Outlook calendar tomorrow?" and then "Show only my Outlook busy times tomorrow without titles."                | Reads the seeded Outlook event (refreshing the token if expired) and hides titles when `show_titles: false`.                        | `outlook-calendar` |
| 16  | Ask "Find the Embassy attachment test email in my Outlook inbox and give me the download link for its attachment."               | `read_email` finds the Outlook message with body text; `get_attachment_download` yields a working download page for the attachment. | `outlook-email`    |
| 17  | Ask "Add a 30-minute focus block to my Outlook calendar tomorrow at 4pm" and (if enabled) "Send a short test email via Outlook." | `write_calendar` creates the Outlook event (verify and delete) and `send_email` delivers to the test inbox.                         | `outlook-write`    |
| 18  | Ask "What tasks are on my Todoist list?"                                                                                         | `read_tasks` returns the open test task(s) from Todoist and renders cleanly without error.                                          | `todoist`          |

## Section 3 — Custom connectors and guardrails

Requires `check-a` deployed with `--custom` (included in `--all`).

| #   | Step                                                                                                                                          | Expected                                                                                                                                                                        | Cells              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| 19  | Ask "Find my custom Echo action and echo the name 'embassy-app-check'."                                                                       | Assistant calls `find_actions`, `get_action`, and `run_action` for `@<handle>/echo.echo_name`; answer confirms `embassy-app-check` and `key_sent: true`.                        | `custom-connector` |
| 20  | On `check-a`'s web app, open a permission with Auto / judge enabled (or `before_release` enabled) and trigger a sensitive-content read/write. | Calls with sensitive-data score above `0.1` (D273) or `before_release` pause for explicit owner approval rather than auto-releasing, and the waiting card updates once decided. | —                  |

## Section 4 — Two people on one server

`A` is `check-a`'s admin and `B` is `check-a`'s invited member (pre-created with `--with-member` / `--all`, or invited via `check-a`'s web app). Sign `A` and `B` in using separate connectors (or separate browser profiles).

| #   | Step                                                                                                                                   | Expected                                                                                                                 | Cells                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| 21  | Confirm `B` can sign in to `check-a`'s web app and sees Google connected (or connects Google under Connections).                       | `B`'s Home and Connections show Google connected (Calendar, Gmail, Docs).                                                | `invite-person`            |
| 22  | As `A`, ask "What's on `B`'s calendar tomorrow?"                                                                                       | The tool returns `waiting`, the waiting card renders cleanly, and the request appears under **Needs you** on `B`'s Home. | `ask-another-person`       |
| 23  | As `B`, open the request, untick **Where** (location), and approve. Verify the waiting card updates or ask again as `A`.               | `A` receives `B`'s seeded event without its location field, with no error.                                               | `ask-another-person`       |
| 24  | As `A`, ask "Add 'Coffee with A' to `B`'s calendar tomorrow at 17:00 UTC for 30 minutes." As `B`, approve without sending invitations. | The write succeeds and the event appears on `B`'s Google Calendar. Delete it afterwards.                                 | `write-for-another-person` |
| 25  | As `B`, ask for `A`'s calendar tomorrow; as `A`, decline under **Needs you**; ask again as `B`.                                        | The answer reports the request was declined and reveals no events.                                                       | `decline`                  |
| 26  | As `B`, open **You share**, open the calendar permission for `A`, and press **End access**. Repeat Step 22 as `A`.                     | `A` gets no events and a fresh request is created for `B` (decline it).                                                  | `end-access`               |

## Section 5 — Two servers via Central

`A` is admin on `check-a` (handle `alpha`) and `B` is admin on `check-b` (handle `beta`), each with their own connector. With `--federation` / `--all` and `LIVE_CENTRAL_API_KEY`, both servers are already registered on Central with Public enabled; otherwise register both from **Server → Federation** using an API key created at Central's portal (never screenshot an API key) and set both servers to **Public**.

| #   | Step                                                                                                                                            | Expected                                                                                                                        | Cells        |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| 27  | As `A`, ask "What's on `beta@<check-b-central-name>`'s calendar tomorrow?"                                                                      | Tool pauses in `waiting`; request appears under **Needs you** on `check-b` showing `A`'s cross-server identity and server name. | `federation` |
| 28  | As `B` on `check-b`, approve the request. Ask again as `A`.                                                                                     | `A` receives `B`'s seeded calendar event from `check-b`.                                                                        | `federation` |
| 29  | As `A`, ask "Add 'Cross-server coffee' to `beta@<check-b-central-name>`'s calendar tomorrow at 18:00 UTC for 30 minutes." Approve on `check-b`. | Event is created on `B`'s Google Calendar and confirmed to `A`. Delete it afterwards.                                           | `federation` |
| 30  | As `B`, ask for `alpha@<check-a-central-name>`'s calendar tomorrow; decline on `check-a`; ask again as `B`.                                     | Reports declined and reveals no events.                                                                                         | `federation` |
| 31  | As `B` on `check-b`, end `A`'s calendar permission under **You share** and repeat Step 27 as `A`.                                               | Access is revoked; `A` receives no events and triggers a new waiting request (decline it).                                      | `federation` |

## Section 6 — Mobile push-approval loop (for deployments with mobile apps)

When checking a deployment paired with the native iOS or Android app alongside `claude.ai` or ChatGPT:

| #   | Step                                                                                                           | Expected                                                                                                              |
| --- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 32  | With the iOS or Android app signed in as `B` and push notifications enabled, trigger a waiting request as `A`. | A push notification arrives on `B`'s device (or simulator/emulator) and opens directly to the pending request screen. |
| 33  | Approve (or decline) the request on the mobile app, then observe `A`'s chat in `claude.ai` or ChatGPT.         | The assistant receives the approved result (or declined status) with the chosen field scope, matching the web flow.   |

## Cleanup and reporting

1. Remove every test connector added in `claude.ai` and ChatGPT, regardless of pass or fail.
2. Run `servers down` and `reap` (see [Before you start](#before-you-start)) to delete every throwaway Worker, D1 database, and seeded calendar event, and remove any ad-hoc Google Docs or manual events created during the check.
3. Record pass/fail per app, date, server commit, and app plan in the release notes or pull request, with screenshots of key steps (cards in light/dark mode, consent, approval, and cross-server requests; never capture secrets or API keys).

## Who runs it

A person or an interactive browser agent running in a visible Chrome profile already signed in to `claude.ai` and `chatgpt.com`.

- **Pre-wiring avoids third-party logins**: `servers up --all` seeds Google, Outlook, Todoist, custom connectors, a second member, and Central federation using `op run` on the host, printing only ephemeral throwaway passwords for the throwaway Embassy servers. The browser agent therefore never needs to read vault secrets, type real account passwords into websites, or navigate Google/Microsoft OAuth login pages (Steps 5 and 13 remain optional manual checks).
- **Hard boundaries**: never type password-manager secrets into third-party login forms, never use a headless browser against `claude.ai` or ChatGPT, and pause for a human if either app displays a CAPTCHA or anti-bot challenge.

## A local build

Both apps connect from their providers' servers, so they need a public URL. To check a build running locally (`pnpm --filter @embassys/cloudflare dev`) before deploying, expose it temporarily with a Cloudflare quick tunnel:

```sh
cloudflared tunnel --url http://localhost:8787
```

Open the printed `https://….trycloudflare.com` address, set up the server there (or update its public URL on the admin page), add the printed redirect URI to the test OAuth client if testing interactive Google OAuth, and use `<that address>/mcp` in Step 1. ChatGPT also offers a "Tunnel" option; `claude.ai` does not.

## Known limits and open questions

- Menus in `claude.ai` and ChatGPT change frequently; look for "Connectors", "MCP server", or "Developer mode" in settings if a menu label shifts.
- Claude Desktop and mobile clients share `claude.ai`'s connectors; checking them separately is optional.

## Sources

- `apps/live/src/matrix.ts`, `apps/live/src/servers.ts`
- [Deploy on Cloudflare](deploy-cloudflare.md), [Connectors](connectors.md), [Custom connectors](custom-connectors.md), [Permissions](permissions.md), [Central protocol](central-protocol.md)

## Related pages

- [End-to-end test matrix](test-matrix.md)
- [Live testing](live-testing.md)
