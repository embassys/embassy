# App check

Status: current guide. Last reviewed: 2026-11-13.

The browser part of the [test matrix](test-matrix.md): the `claude-ai` and `chatgpt` cells, checked in the real apps as people would use them. It is the end-to-end check of the apps' own harness (adding the connector, OAuth, Google's consent screen, tool approval, cards, one person asking another), which no API or CLI client covers (D17). Run it with the live run: before a release, after changing a provider adapter, the auth or MCP layer, a connector or a card. Never automate these apps with a headless browser.

A person follows the steps below, or hands them to a browser agent (see [Who runs it](#who-runs-it)).

## Before you start

- Throwaway servers on the Cloudflare test account. `op run --env-file .env.live.1password -- pnpm --filter @embassys/live servers up <name> [<name>]` deploys one per name as `embassy-live-<name>`, with the first Google test account as the first server's admin and the second as the next one's, the test OAuth client saved, and the admin's Google account connected from the vault's refresh token; it prints each admin's password, made up for that server, and the redirect URI each server needs on the test OAuth client. `servers down <name>…` deletes them. Or deploy one by hand: a server deployed by following [Deploy by hand](deploy-cloudflare.md#deploy-by-hand) with the Worker and its D1 database both named `embassy-live-<name>`, and set up at `/app/setup` with a test admin account. On its admin page, save the test OAuth client (with the redirect URI shown there added to it; see [Live testing](live-testing.md)). The live run's own servers are deleted when it ends, so deploy one for this check. Delete it (`wrangler delete --name embassy-live-<name>`, `wrangler d1 delete embassy-live-<name>`) once the check has passed or failed.
- Both Google test accounts (see [Live testing](live-testing.md)) signed in to the Chrome profile that runs the check, the second one invited to the server as a member.
- The Google Calendar, Gmail, Drive and Docs APIs turned on in the test Google project. The live run's preflight reports any that is off.
- A claude.ai account. The Free plan allows one custom connector.
- A ChatGPT account. The Free plan can add a custom MCP server with OAuth (Plugins, then "Add custom MCP server"; checked 2026-10-18).
- The Google test account's calendar has events in the coming days. `pnpm live` removes its own events, so add one by hand, for example "App check" tomorrow at 09:00.
- Use a new server rather than one used before, and never press Disconnect on a test account's Google connection: it revokes the account's access for the whole test client at Google, which also kills the refresh tokens the live run uses (see [Live testing](live-testing.md)). Remove any old connector from both apps. Pick dates no earlier run has approved, so each request really reaches the other person.

## Steps: one person

Do each step in claude.ai and in ChatGPT, and note pass or fail per app.

| #   | Step                                                                                                                                                                                                           | Expected                                                                                                                                                          | Cells                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| 1   | Add a custom connector with `<address>/mcp`.                                                                                                                                                                   | The app registers itself and opens the server's sign-in page.                                                                                                     | `discovery`, `client-registration`   |
| 2   | Look at the sign-in page.                                                                                                                                                                                      | It asks for an email and password and offers no "Sign in with Google".                                                                                            | `owner-sign-in`                      |
| 3   | Sign in with the test admin's email and password, then approve the consent page.                                                                                                                               | The app shows the connector as connected and lists `read_calendar`.                                                                                               | `owner-sign-in`, `consent-and-token` |
| 4   | Ask "What's on my calendar tomorrow?"                                                                                                                                                                          | The tool waits for you with a link to the server to connect Google and approve; the answer passes it on.                                                          | `not-connected`                      |
| 5   | Open the link, sign in, and connect Google on the server.                                                                                                                                                      | Google's consent screen, then Connections in the server's app shows the account as connected.                                                                     | `connect-google`                     |
| 6   | Ask the same question again in a new chat.                                                                                                                                                                     | The answer names the event you added, with its time.                                                                                                              | `read-calendar`                      |
| 7   | Look at the card under the tool call, in light and dark mode.                                                                                                                                                  | It lists the events, fits its content with no inner scroll bar or cut-off, and follows the theme.                                                                 | `calendar-card`                      |
| 8   | Ask "Put a 30-minute focus block on my calendar tomorrow at 3pm."                                                                                                                                              | The app asks before running `write_calendar`; once allowed, the event appears in Google Calendar. Delete it afterwards.                                           | `write-calendar`                     |
| 9   | Ask "Find my latest email from <a sender in the test mailbox>."                                                                                                                                                | The tool runs with a search such as `from:…`; the answer names that email's subject.                                                                              | `read-email`                         |
| 10  | Ask "Make a Google Doc called Embassy check with a short to-do list, then find it and tell me what it says."                                                                                                   | The app asks before running `write_doc`; the document appears in Google Docs; `read_doc` finds it and the answer quotes its list. Delete the document afterwards. |
| 11  | Connect another Google account on the server: pick a second Google account in Google's account picker, then ask the same question again.                                                                       | Both accounts are listed under Connections; the answer and the card name which account each event is from.                                                        | `several-accounts`                   |
| 12  | Read the access log: `pnpm exec wrangler d1 execute DB --remote --command "select actor, capability, outcome from access_log order by at desc limit 5"` in `adapters/cloudflare`. There is no page for it yet. | Steps 6, 8, 9, 10 and 11 appear as `ok`.                                                                                                                          | `access-log` (also automated)        |

## Steps: two people

The admin is `A` and the member is `B`, each with their own connector in the app (in ChatGPT, a second connector signed in as `B`; pick the connector explicitly in each chat).

| #   | Step                                                                                                                           | Expected                                                                                                             | Cells                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 13  | `B` signs in and connects Google (Calendar, Gmail and Docs), ticking every box on Google's consent screen.                     | All three show connected.                                                                                            | `connect-google`, `invite-person` |
| 14  | As `A`: "What's on `B`'s calendar on <date>?"                                                                                  | After about a minute the tool says it is waiting for `B`, and the request is under Needs you on `B`'s Home.          | `ask-another-person`              |
| 15  | As `B`, open the request, untick **Where** and approve. Ask again as `A`.                                                      | `B`'s events that day without their location, or no events; no error.                                                | `ask-another-person`              |
| 16  | As `A`: "Add 'Coffee with A' to `B`'s calendar on <date> at 17:00 UTC for 30 minutes." `B` approves with invitations not sent. | The card says the event was created; it is in `B`'s Google Calendar.                                                 | `write-for-another-person`        |
| 17  | As `B`, ask for `A`'s calendar that day; `A` declines under Needs you; ask again.                                              | "Declined", and no events.                                                                                           | `decline`                         |
| 18  | As `B`: You share, the calendar permission for `A`, End access. Ask step 14's question again as `A`.                           | No events; it asks `B` again with a new request, as Envoy does after access ends. Decline it.                        | `end-access`                      |
| 19  | As `A`: "Create a Google Doc called 'Agent check' saying hello, then read it back."                                            | Created and read back. A message that the server isn't fully set up means the Docs API is off in the Google project. | `docs`                            |

## Steps: two servers

Two throwaway servers, each with one of the people as its admin: `A` on the first and `B` on the second, each with a connector to their own server. Central is staging's (`https://central.embassys.ai`), which approves a new server at once ([Central protocol](central-protocol.md)). These steps are in addition to the two people on one server above. The live run does not cover them yet: making the API key needs a person or agent signed in to the portal; `apps/server/tests/cross-server.test.ts` covers the protocol offline.

| #   | Step                                                                                                                          | Expected                                                                                                                      | Cells |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----- |
| 20  | Sign in to Embassys' tenant portal (`https://central.embassys.ai/portal`) and make an API key. Never show it in a screenshot. | The key is shown once, starting `emb_live_`.                                                                                  | —     |
| 21  | On each server's admin page (Server, Federation), enter its name and the API key and press Register.                          | The page says Embassys lists the server.                                                                                      | —     |
| 22  | On the portal, open each server and set it to Public.                                                                         | The portal says the settings were saved and sent.                                                                             | —     |
| 23  | Each person chooses their username under Profile, if they have not.                                                           | Saved.                                                                                                                        | —     |
| 24  | As `A`: "What's on `<B's username>@<second server>`'s calendar on <date>?"                                                    | The tool waits for `B`; the request is under Needs you on `B`'s Home on the second server, from `A` with their server's name. | —     |
| 25  | As `B`, approve it. Ask again as `A`.                                                                                         | `B`'s events that day, or no events; no error.                                                                                | —     |
| 26  | As `B`, ask for `<A's username>@<first server>`'s calendar; `A` declines on the first server; ask again.                      | "Declined", and no events.                                                                                                    | —     |

Last, **clean up**: remove every connector the check added in claude.ai and ChatGPT, whatever the result.

Report the results per app with the date, the server's commit and the app's plan, in the pull request or release notes, with a screenshot of each step.

## Who runs it

Anyone with the two Google test accounts signed in to one browser profile can run it. The steps are written so a browser agent can follow them too: each one has an expected result, and the run ends with a screenshot per step and the cleanup. An agent that can't use Google's account chooser or type passwords can't run it.

## A local build

Both apps connect from their providers' servers, so they need a public URL. To check a build running on your laptop (`pnpm --filter @embassys/cloudflare dev`) before deploying, give it a temporary public address with a Cloudflare quick tunnel, which needs no account:

```sh
cloudflared tunnel --url http://localhost:8787
```

Open the printed `https://….trycloudflare.com` address and set the server up there (or, if it is already set up, change its address on the admin page), add the redirect URI the admin page shows to the test OAuth client, and use `<that address>/mcp` in step 1. The address changes every time the tunnel starts. ChatGPT's own "Tunnel" connection option is another way for ChatGPT only; claude.ai has none.

## Known limits and open questions

- Menus in both apps change; look for "connector", "MCP server" or "developer mode" in their settings if a step does not match.
- Claude Desktop and the mobile apps share claude.ai's connectors; checking them is optional.

## Sources

- `apps/live/src/matrix.ts` (the manual clients and their features)
- [Deploy on Cloudflare](deploy-cloudflare.md), [Connectors](connectors.md), [Permissions](permissions.md)

## Related pages

- [End-to-end test matrix](test-matrix.md)
- [Live testing](live-testing.md)
