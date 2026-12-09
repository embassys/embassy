# Rules for new endpoints

Status: current. Last reviewed: 2026-12-04.

The rules every route follows, a deployment's own included, so that a route added later is as safe as the ones reviewed. Each rule says what the server already does for every route and what a new route must do. A change that breaks a rule records a decision in [Decisions](decisions.md) first.

## Behavior

### Request body size

- Every body is capped before anything reads it, in the outer app (`apps/server/src/body-limit.ts`, D130): before the limiter, a deployment's own routes, Better Auth and every route. A body over the cap answers 413 `body_too_large`. A body sent without `Content-Length` is counted as it arrives and cut off at the cap, so a route never sees more.
- The cap is **64 KiB** unless the path is listed. That covers signing in, client registration, setup, recovery, unsubscribe, the phone apps' sign-in and the web app.
- `/mcp`, `/v1/*` and `/federation/*` take up to **2 MiB**. The largest valid bodies there are a tool call (an email body of up to 100,000 characters), a staged attachment upload (`PUT /v1/attachment-upload/:id`, up to 2 MiB raw bytes authenticated by a single-use `X-Upload-Token`, D271) and a phone's calendar answer (checked to at most 1.4 MB). Federation's own check holds a signed call to 256 KiB.
- A new route gets the small cap. Raise a path only on purpose: name the largest valid body the route takes, give it the smallest cap that holds it, and test both sides of the limit (`apps/server/tests/body-limit.test.ts`).
- A route that reads a body itself, rather than through `parseBody` or `parseForm`, still reads it whole only within the cap. A body read from elsewhere, such as a provider's answer or a webhook's reply, gets a cap of its own (`MAX_RESPONSE_BYTES`, `cappedBytes`).
- The caps follow from Embassy's own largest valid inputs, so they are fixed, not a setting. A deployment that wants tighter limits sets them at its proxy.

### NUL characters

- No storage keeps a NUL character (`\0`) in text: Postgres refuses it. `parseValue`, and so `parseBody`, `parseQuery` and every path value read through it, refuses a value with one anywhere, in a string or a key, with 422 `schema_validation_failed` naming the field. `parseForm` and `adminForm` answer 400.
- A value a route reads itself that reaches Postgres with one fails there (`22021`), and `onError` answers 400 `invalid_request`, not 500, without logging it as the server's failure (`apps/server/src/errors.ts`). A new route reads what it stores through `parseValue`.

### Limits for callers without an account here

- A route that a caller without an account on this server can reach (a call another server signs, a link, a sign-in, a form before sign-in) asks the deployment's limiter (`security.throttle`) before it writes anything for that caller: no row, no stand-in, no email or push. Its `LimitedCall` names who is asking in a way the deployment can count: the address, a hash of the presented credential, the asking server (`federation`, D131).
- A new route of that kind is covered by a kind that is already asked at its path (`edge` on `/mcp` and `/v1/*`, `auth` on the sign-in paths), or adds a kind of its own to `LimitedCall` (`packages/core/src/throttle.ts`), documented in [Hooks for running at scale](hosting-hooks.md).
- The deployment decides the numbers through its own limiter. A server whose deployment passes none counts with the default limiter (`apps/server/src/default-limiter.ts`, D136), whose numbers are the admin's settings; a new kind gets a default there only by a decision. Embassy's own fixed limits are wrong passwords per account and sign-in links per address (`apps/server/src/limits.ts`, D134).
- A refusal answers 429 with when to try again (`retry_after` and a `Retry-After` header), in the protocol's own shape. Test that the refused call wrote nothing (`apps/server/tests/cross-server.test.ts`).

### No writes before sign-in

- A route that a caller nobody signed in as can reach writes no row for that caller, unless the route is the one way to make them something the server must remember: setup, an invite taken, a sign-in link to an account that exists, a request another server's person makes of someone here. A sign-in in progress is kept in a sealed `state` or an encrypted cookie: the phone apps' start (`/auth/mobile/start`) and a provider sign-in's state (D133).
- An assistant's metadata document is fetched at authorize and stored only once a person is signed in (D132). Client registration, the one route that stores a client for anyone, is off unless the admin or the deployment turns it on, and a client nobody lets in is swept a day after it was stored.
- A call from another server makes the asker's stand-in only when its target is someone here, and a stand-in that never asked anything is swept a day after it was made (D133).
- A new route of that kind keeps what it needs in the request, a sealed value or a cookie, rather than a row, and tests that a call without a session wrote nothing (`apps/server/tests/assistant-registration.test.ts`, `apps/server/tests/oidc.test.ts`, `apps/server/tests/sign-in-links.test.ts`, `apps/server/tests/cross-server.test.ts`).

### No limits per client address

- Embassy counts nothing per client address, and no `LimitedCall` carries one: an address is shared by many people behind one network and changed at will by one attacker, and the proxy or WAF in front sees it first (D134).
- A limit counts against a business entity: an account, a server, a person asking, an asking server. A limit on guessing counts failures only, and only for something that exists, so a guess at something that doesn't writes nothing.
- A secret nobody can guess (the deploy secret, an invite, a reset link) gets no lock: a lock would let anyone keep its owner out.

### Email to people who never signed up

- An email Embassy sends to someone because another person's assistant asked them (a request email, a guest's own email, D129) asks the deployment's limiter first, as `email` (`apps/server/src/notifications.ts`, D82). The call names the recipient (`userId`), whether they have a sign-in of their own (`signedIn`, false for a guest the server added for an address an assistant asked), who asked (`aboutId`) and the asker's server (`server`, D131). A refusal leaves the email unsent; the request still waits in the app.
- So a deployment can cap mail to strangers however it chooses, per recipient, per asker or per asking server; without a limiter of its own, the default one sends someone who never signed in five a day, whoever asks (D136). Embassy's own caps are request emails and pushes an hour about one asker (5 and 20 by default, settings, D136), 30 pushes an hour to one person, and three sign-in links in 15 minutes to one address, sent only to an account that exists (`apps/server/src/notifications.ts`, `apps/server/src/limits.ts`, `apps/server/src/services.ts`).
- An address that opted out (D129) gets nothing, whatever the limiter says.
- A new route or job that emails or pushes to someone on another person's behalf asks the same `email` call, or adds a kind of its own to `LimitedCall`, before it sends, and tests that a refusal sent nothing. Who may make a guest for an unknown address, and how many a person may ask, is the deployment's `hooks.onUnknownEmail`; Embassy adds no limit of its own there.

### Calls held open for an answer

- A call that waits for someone's answer (a request, a write to confirm, a phone's answer, the holder's own decision) asks the deployment's limiter first, as `wait` with the person held, the assistant and the asking server for someone on another one; a refusal answers what the call would after its wait, at once, without holding (D135).
- While it waits it checks the database after 1, 2 and 4 seconds, then every 5, through `Decisions.waitFor` (`backoffMs` in `packages/core/src/decisions.ts`), never in a loop of its own, and reads the row again after each wake: the database is the only truth. A write that decides what a call may wait on is a store write `watchStorage` sees or an access event, so `announce` hears it (`decidedId` in `apps/server/src/events.ts`).
- A new route or tool that holds a call does the same and tests that a refused hold answers at once (`apps/server/tests/held-waits.test.ts`).

### Requests the server sends for a caller

- A request the server sends for an account to an address that account's assistant chose (a webhook, a callback) asks the limiter first, as its own `LimitedCall` kind naming the account, and counts whether or not it succeeds. The test POST `events/subscribe` sends asks `webhook` (D136); a callback verified in the last five minutes is reused without one. A refusal answers `rate_limited` and sends nothing.
- A new route or job that sends such a request does the same, reaches only public addresses (`isPublicAddress` in `apps/server/src/webhooks.ts`), and tests that a refusal sent nothing (`apps/server/tests/mcp-events.test.ts`).

### A ceiling without the deployment's limiter

- Every kind that lets one account, one other server or one stranger make the server do work in a loop has a number in the default limiter (D136): tool calls and new people asked per account, held calls per account and per other server, calls per other server and per person there, emails to someone who never signed in, test POSTs per account. Each number is a setting (`limits` in `apps/server/src/settings.ts`, the admin page, `EMBASSY_LIMIT_<NAME>`); 0 turns it off.
- Its counters are database rows, one statement per check, never memory alone, so they hold on serverless hosts; a refused key is remembered per instance until its window ends, and a failing database lets calls through.
- A new kind of that sort adds its number there, by a decision, with a test that the server refuses past it (`apps/server/tests/default-limiter.test.ts`).

### Links any page can open

- A `GET` ends no session and hands nothing over, since any page can make a browser open a link. The phone apps' sign-in link (`/auth/mobile/authorize`) signs nobody out; for a browser already signed in, handing the app its code takes the person's own **Continue**, a same-origin POST (`hono/csrf`), as signing out does (`POST /auth/logout`) (D137). Programmatic attachment downloads (`GET /v1/attachment-download/:id`, D282) require the 60-second vault-sealed token in the `X-Download-Token` header and never read query strings or session cookies, so no browser link or cross-site navigation can trigger them.
- A new route that ends a session or hands over a credential is a POST checked the same way, and tests that a GET and another site's post do neither (`apps/server/tests/contract.test.ts`).

### Other sites' pages

- Only the web apps the deployment names (`clients.webApps`, D152) may call the server from their own pages, and only the paths in `WEB_APP_PATHS` (`apps/server/src/app.ts`): CORS for those origins, the session in a header, never with credentials, so no cookie of this server reaches another site's request. A route another server's web app must call is added there, with a test in `apps/server/tests/web-apps.test.ts` that an unnamed origin gets no CORS headers.

### Memory per instance

- What an instance keeps in memory for a name a caller chooses is bounded: central's directory lookups keep at most 10,000 names, dropping the oldest (`MAX_NAMES` in `packages/central/src/directory.ts`). A new map keyed by caller input gets a bound of its own, with a test past it.

### Ids in a provider's URL

- An id a connector puts into a provider's URL path is checked first: `encodeURIComponent` leaves `.` and `..` as they are, which would name another endpoint with the owner's token. Google calendar and event ids refuse `.`, `..` and `/` (`packages/connector-google/src/calendar.ts`); document ids match a pattern (`docs.ts`). A new connector checks its ids the same way, with a test that a refused id reaches no provider.

## Sources

- `apps/server/src/body-limit.ts`, `apps/server/src/app.ts`
- `apps/server/tests/body-limit.test.ts`
- `apps/server/src/federation-signed.ts` (`cappedBytes`)
- `packages/core/src/throttle.ts` (`LimitedCall`), `apps/server/src/routes/federation.ts`, `apps/server/tests/cross-server.test.ts`
- `apps/server/src/notifications.ts` (the `email` call), `apps/server/src/limits.ts`
- `packages/auth/src/assistant-discovery.ts`, `apps/server/tests/assistant-registration.test.ts`
- `packages/core/src/decisions.ts`, `apps/server/src/services.ts` (`mayHold`), `apps/server/src/events.ts` (`decidedId`), `apps/server/tests/held-waits.test.ts`
- `apps/server/src/default-limiter.ts`, `apps/server/src/mcp-events.ts` (the `webhook` call), `apps/server/tests/default-limiter.test.ts`, `apps/server/tests/mcp-events.test.ts`
- `apps/server/src/routes/mobile.ts`, `apps/server/tests/contract.test.ts` (`GET /auth/mobile/authorize`)
- `packages/central/src/directory.ts`, `packages/central/tests/central-keys.test.ts`
- `packages/connector-google/src/calendar.ts`, `packages/connector-google/tests/google.test.ts`

## Related pages

- [Architecture](architecture.md)
- [Client API](client-api.md)
- [Hooks for running at scale](hosting-hooks.md)
- [Central protocol](central-protocol.md)
- [Decisions](decisions.md) (D82, D129, D130, D131, D132, D133, D134, D135, D136, D137, D271, D282)
