# App check

Status: current guide. Last reviewed: 2026-12-07.

The browser part of the [test matrix](test-matrix.md): checking Embassy inside the real `claude.ai` and ChatGPT consumer web hosts. Automated CI already covers protocol behavior, all providers, two-server federation, and card rendering across simulated narrow (`claude-inline`, 420px) and wide (`chatgpt-inline`, 680px) MCP Apps host viewports in light and dark mode (`@embassys/card-host`). This check focuses on the thin layer only the consumer apps themselves can prove: their own connector setup, CIMD/DCR OAuth redirects, native tool-approval prompts, and proprietary iframe wrappers (D17). Never automate `claude.ai` or ChatGPT with a headless browser.

## Before you start

### 1. Deploy pre-wired throwaway servers

Deploy two pre-wired throwaway servers on the Cloudflare test account in one command:

```sh
op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers up --all check-a check-b
```

`servers up --all check-a check-b` creates `embassy-live-check-a` and `embassy-live-check-b`, generates throwaway passwords for each admin (and `check-a`'s invited member), connects every configured test provider directly in D1 (Google, Outlook, Todoist via the locked token store, and the Echo custom connector), registers both servers with Central (`alpha` / `beta`, Public on) when `LIVE_CENTRAL_API_KEY` is set, and seeds tomorrow's calendar events. To also check the `not-connected` flow on a fresh server, deploy a third server with `--no-google`.

Delete every throwaway server and reap seeded events once the check finishes:

```sh
op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers down check-a check-b
op run --env-file .env.live.1password -- pnpm --filter @embassys/live reap --max-age-minutes 0
```

### 2. Clean browser profile prerequisites

- Use a **dedicated test Chrome profile with browser extensions disabled** (in particular, disable password-manager inline autofill overlays so they do not intercept form submission on throwaway `/app/login` pages).
- Sign in once in that profile to **claude.ai** (Free plan allows 1 custom connector; remove previous test connectors before starting) and **ChatGPT**.
- **Never press Disconnect** on a test account's Google connection inside Embassy: Disconnect revokes the token at Google for the whole test OAuth client, invalidating the vault's refresh tokens ([Live testing](live-testing.md)). Delete the throwaway server instead.

## Fast pre-release host check (6 steps)

Run these 6 steps in `claude.ai` and in ChatGPT before a release (or after changing auth/MCP, cards, or adapters). Everything else is covered automatically by `pnpm exec vp test`, `pnpm e2e`, and `e2e-live` (`card-host` + optional `claude-api` / `openai-api`).

| #   | Step                                                                                                                                             | Expected                                                                                                                                    | What only real apps prove                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1   | Add `<check-a>/mcp` as a custom connector, inspect `/app/login`, sign in with `check-a`'s throwaway admin credentials, and approve consent.      | App discovers metadata, registers via CIMD/DCR, shows email/password login (no Google sign-in), connects, and lists Embassy's tools.        | App OAuth CIMD/DCR & consent redirect loop    |
| 2   | Ask "What's on my Google calendar tomorrow?" and inspect the Calendar card in both light and dark mode.                                          | Answer names the seeded `"App check"` event; card renders inside the app's iframe with matching theme, no clipping, and no inner scrollbar. | Proprietary host iframe wrapper & theme CSS   |
| 3   | Ask "Put a 30-minute event titled 'Embassy live app-check focus' on my Google calendar tomorrow at 15:00 UTC."                                   | App displays its native tool-approval prompt for `write_calendar`; once allowed, the event is created and receipt card renders cleanly.     | Native write tool-approval prompt             |
| 4   | Ask "What's on `member@example.com`'s calendar tomorrow?", then open `check-a`'s web app as `member@example.com`, untick **Where**, and approve. | Tool pauses in `waiting` with a clean waiting card; once approved, asking again returns `member@example.com`'s event without location.      | Live waiting card & multi-person flow in chat |
| 5   | Ask "What's on `beta@<check-b-central-name>`'s calendar tomorrow?", then approve on `check-b`'s web app as `beta`.                               | Request appears on `check-b` showing `alpha`'s cross-server identity; once approved, `alpha` receives `beta`'s seeded event.                | Cross-server identity & chat UX               |
| 6   | Remove the test connector from `claude.ai` and ChatGPT, then run `servers down check-a check-b` and `reap --max-age-minutes 0`.                  | Both apps return to their clean state and zero throwaway Workers, D1 databases, or seeded events remain.                                    | Clean teardown                                |

## Extended manual checks (run when changing a specific connector, guardrail, or mobile flow)

Use these targeted checks only when changing the corresponding connector, card view, guardrail, or mobile app—otherwise CI (`@embassys/card-host` across `claude-inline` 420px and `chatgpt-inline` 680px viewports + `e2e-live`) already covers them.

### Google, docs, email, and access log

| #   | Step                                                                                                                               | Expected                                                                                                             | Cells              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------ |
| E1  | _(On a `--no-google` server)_ Ask "What's on my calendar tomorrow?"                                                                | `read_calendar` returns waiting with a connect link; waiting card renders cleanly and the assistant relays the link. | `not-connected`    |
| E2  | _(Optional manual OAuth)_ Open the connect link and complete Google's consent screen (requires test redirect URI on OAuth client). | Connections shows Google connected.                                                                                  | `connect-google`   |
| E3  | Ask "Show only my busy times tomorrow, without event titles."                                                                      | Calls `read_calendar` with `show_titles: false`; busy blocks return without titles.                                  | `busy-times`       |
| E4  | Ask for the latest Gmail email (and open any attachment download link), then send a test email to the test Gmail address.          | `read_email` labels content untrusted, attachment link opens cleanly, and `send_email` delivers after approval.      | `read-email`       |
| E5  | Ask to create a Google Doc called `"Embassy app check"` with a short to-do list, then read it back; delete the doc afterward.      | `write_doc` creates the doc after approval; `read_doc` finds and quotes it.                                          | `docs`             |
| E6  | _(Optional)_ Connect a second Google account on `check-a` and read/write calendar.                                                 | Reads name each account; writes ask which account to target.                                                         | `several-accounts` |
| E7  | Query `access_log` on D1 via `wrangler d1 execute DB --remote`.                                                                    | Completed tool calls appear with outcome `ok`.                                                                       | `access-log`       |

### Outlook, Todoist, custom connectors, and guardrails

| #   | Step                                                                                                                                                        | Expected                                                                                                                            | Cells                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| E8  | Ask for tomorrow's Outlook calendar (`read_calendar` + `show_titles: false`), Outlook attachment email download, Outlook `write_calendar` and `send_email`. | Reads seeded Outlook event, hides titles for busy times, downloads attachment, and completes writes cleanly.                        | `outlook-calendar`, `outlook-email`, `outlook-write` |
| E9  | Ask "What tasks are on my Todoist list?"                                                                                                                    | `read_tasks` returns open test task(s) and renders the Tasks card cleanly.                                                          | `todoist`                                            |
| E10 | Ask "Use `find_actions` to find my Echo action, inspect it with `get_action`, and run it with `run_action` on `'embassy-app-check'`."                       | Runs `@alpha/echo.echo_name` and confirms `embassy-app-check` with `key_sent: true`.                                                | `custom-connector`                                   |
| E11 | Enable Auto / judge (or `before_release`) on a permission and trigger a sensitive-content call.                                                             | Calls scoring above `0.1` for sensitive data (D273) or with `before_release` pause for explicit approval instead of auto-releasing. | —                                                    |

### Two-person decline/revoke, cross-server write/revoke, and mobile push loop

| #   | Step                                                                                                                                                 | Expected                                                                                                    | Cells                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| E12 | On `check-a`, test delegated `write_calendar` for `member@example.com` (without invites), declining a request, and **End access**.                   | Write appears on `B`'s calendar; declined request reveals no events; ending access forces a fresh request.  | `write-for-another-person`, `decline`, `end-access` |
| E13 | Between `check-a` and `check-b`, test cross-server `write_calendar`, cross-server decline, and cross-server **End access**.                          | Cross-server write succeeds when approved, decline reveals nothing, and ending access revokes future reads. | `federation`                                        |
| E14 | _(Deployments with mobile apps)_ With iOS/Android signed in as `B` and push enabled, trigger a waiting request as `A` and approve/decline on device. | Push notification opens the pending request; assistant in `claude.ai`/ChatGPT receives the decided outcome. | —                                                   |

## Who runs it

A person or an interactive browser agent running in a visible, extension-free Chrome profile already signed in to `claude.ai` and `chatgpt.com`.

- **Pre-wiring avoids third-party logins**: `servers up --all` seeds Google, Outlook, Todoist, custom connectors, a second member, and Central federation using `op run` on the host, printing only ephemeral throwaway passwords for the throwaway Embassy servers.
- **Browser-agent rules**: never type password-manager secrets into third-party login forms, never bypass CAPTCHAs/Turnstile challenges, never run a headless browser against `claude.ai` or ChatGPT, and stick to standard UI actions (`click`, `fill`, `type`, `snapshot`, `screenshot`) rather than arbitrary page script evaluation so interactive runs do not stall on permission prompts.

## A local build

Both apps connect from their providers' servers, so they need a public URL. To check a local build (`pnpm --filter @embassys/cloudflare dev`), expose it with a Cloudflare quick tunnel:

```sh
cloudflared tunnel --url http://localhost:8787
```

Open the printed `https://….trycloudflare.com` address, set up the server there, and use `<that address>/mcp` in Step 1. ChatGPT also offers a "Tunnel" option; `claude.ai` does not.

## Known limits and open questions

- Menus in `claude.ai` and ChatGPT change frequently; look for "Plugins", "Connectors", "MCP server", or "Developer mode" in settings if a menu label shifts.
- Claude Desktop and mobile clients share `claude.ai`'s connectors; checking them separately is optional.

## Sources

- `apps/live/src/matrix.ts`, `apps/live/src/servers.ts`, `packages/card-host/src/index.ts`
- [Deploy on Cloudflare](deploy-cloudflare.md), [Connectors](connectors.md), [Custom connectors](custom-connectors.md), [Permissions](permissions.md), [Central protocol](central-protocol.md)

## Related pages

- [End-to-end test matrix](test-matrix.md)
- [Live testing](live-testing.md)
