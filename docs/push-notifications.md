# Push notifications

Status: current. Last reviewed: 2026-11-29.

The server tells a person's phone apps when something needs them or a request of theirs was answered, as the Embassys apps expect (docs/compatibility.md). The server decides who is told what and seals each notification to one phone, and central's push relay, which alone holds Embassys' Apple and Google keys, sends it to Apple or Google (D145); they and central carry bytes they cannot read. A deployment with keys of its own sends straight (D143). How the apps register a phone is in [Client API](client-api.md) (`/v1/push-devices`): only the deployment's phone apps may, by bundle ID, iOS's for APNs and Android's for FCM (`clients.mobileApps`, Embassys' `ai.embassys.app` by default, D112, [Compatibility](compatibility.md)); the request email is sent from the same rows ([Email](email.md)). Assistants are told through [MCP events](mcp-events.md), from the same changes.

## Behavior

### What is sent

The same kinds, people, groups and levels as Envoy's `EVENTS` and `observe.py`:

| Kind                      | To                                                            | When                                                                                                                                                                                                | Group       | Level          |
| ------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------- |
| `request_received`        | the owner                                                     | a request waits for them                                                                                                                                                                            | `needs_you` | time-sensitive |
| `review_waiting`          | whoever checks it now (the holder for Ask me, else the owner) | a write or a read is held to confirm (D55, D56); not a first write held with its request, which the request already shows                                                                           | `needs_you` | time-sensitive |
| `connection_needs_reauth` | the account's owner                                           | a connected account needs reconnecting and at least one person's live permission on that kind of data is paused, per product                                                                        | `needs_you` | active         |
| `request_approved`        | the person who asked                                          | their request was approved within the last day, and they are not the owner                                                                                                                          | `updates`   | passive        |
| `request_denied`          | the person who asked                                          | as above, for a refusal                                                                                                                                                                             | `updates`   | passive        |
| `location_request`        | the one install the owner chose as their location device      | an assistant asks for the location                                                                                                                                                                  | none        | background     |
| `calendar_request`        | the install that holds the phone calendar                     | an assistant reads or writes the phone calendar                                                                                                                                                     | none        | background     |
| `share_link_used`         | the link's owner                                              | one of their share links was just used, once per use (D148)                                                                                                                                         | `updates`   | passive        |
| `server_settings_changed` | every admin                                                   | central changed the server's Public or Private or its sign-up approval, saying what changed (D149; not sent since D162, when central's push stopped changing them); also emailed and on Home (D161) | `updates`   | active         |
| `device_join`             | the person's phones, except the one asking                    | a browser or phone asks to be one of their devices, until it is approved, declined, replaced or ten minutes pass (D230)                                                                             | `needs_you` | time-sensitive |
| `agent_sign_in`           | the person's phones                                           | an agent signing in on a browser that is not a device asks a phone to unlock their accounts, until it is answered, ended, replaced or five minutes pass (D231)                                      | `needs_you` | time-sensitive |
| `question_received`       | the person whose agents are asked                             | another person's agent, or one of their own, asks their agents a question, until they approve or deny it or it lapses (D259)                                                                        | `needs_you` | time-sensitive |

Each kind is sent once per person and subject (`notifications`, unique on person, kind and subject). Wording is Envoy's `text.py`, with the catalog's words for what was asked (`contracts/catalog/catalog.json`, `present`), for example "Max’s assistant (max@example.com) asks to see where you are" and "Ada approved your request to see where they are". A request or a check names who asks as the server checked it beside their name (D139): the address they sign in with, or their address on another server and "another server" ("Max’s assistant (max@acme, another server) asks to …"); one's own assistant is "Your assistant". The purpose a requester wrote is never in a push. An ask to join reads "Tab S9 asks to be one of your devices. Approve it with the code it shows", in the thread `keys`, and opens `advanced_protection`; the phone that asked is known by its session (its SHA-256, kept with the notification) and is not told. An agent's sign-in reads "Example Agent wants to connect. Approve it with the number on your screen", in the thread `keys`, and opens `agent_sign_in` with the ask's one-time key. A question for the person's agents reads "Max’s assistant (max@example.com) has a question for your agents", or "Your Claude has a question for your other agents", never the question; it is shown as a request (`kind` `request`) and opens `question` with the question's ID ([Questions between agents](agent-questions.md)). The two background kinds are never shown: they wake the app, which reads the ask over the client API and answers it ([Sensitive answers from a device](sensitive-data.md)).

A phone gets a kind only when its install chose that group (`needs_you`, `updates`) and its session was used within the phone session's 30 days. `request_received`, `review_waiting` and `question_received` are recorded but not pushed past 20 an hour about the same person asking (`pushesPerAskerPerHour`, a setting, 0 for no cap; Envoy's is 3, D136), or 30 an hour to one person, as Envoy's.

### When it is sent

`watchStorage` (`apps/server/src/events.ts`) wraps the stores whose changes make news and emits a typed event for each (D96), which `Notifier` (`apps/server/src/notifications.ts`) hears after MCP events do: requests, approvals, refusals, withdrawals and revocations; held, passed, started, finished, refused and settled writes; held and decided reads; connection status and products; device asks. An ask to join, its approval, a decline and a new secret key are told by the keys routes themselves (D230), which know which phone asked; so is an agent's sign-in asking a phone (D231). After each change the `Notifier` reads the subject again and records what it now means, after the response, on a chain the adapter keeps alive with `waitUntil(embassy.idle())` (D30, D59). When a subject stops waiting (decided, withdrawn, answered, reconnected), its notification is resolved: sends not yet tried are dropped, and every phone that showed it gets a clear with the new badge.

The scheduled job (`runJobs`), which requests run at most every five minutes (D30), re-checks what still waits and resolves what lapsed with time, such as a request past its 7 days or an ask nobody waits for after 120 seconds, then sends what is due. Until the server is next used, a lapsed notification may still show on a phone, where the app shows it as expired (D59).

### The request email

A new `request_received` row is also emailed to the owner, as Envoy's `notify/mail.py` (`send_pending`): marked first so only one pass sends it, passed over (and still marked) for the owner's own assistant, an owner with no address, past five an hour about one person (`requestEmailsPerAskerPerHour`, D136), and when the deployment's limiter refuses it (D82), and unmarked to try again when the send fails: after 5, 10 and 20 seconds, then at the next change or job, until it is an hour old or the request stops waiting. The words for what is asked are the catalog's, as the push's ("wants to see where you are"); see [Email](email.md).

### How it is sent

Each phone gets its own `push_deliveries` row. A send is leased for 30 seconds while it runs, sealed with the install's key (RFC 8291 `aes128gcm`, `sealPush` in `@embassys/core`) and sent by the server's push channel with a collapse id, the level, the fallback line "Something needs you in <brand>" (the server's brand, `Embassys` on Envoy's server, else the server's name, D113) and an expiry. Apple and Google see the device token, the timing and that line, never the text.

- The sealed body is Envoy's `worker.plaintext`: `{v, id, kind, body, thread, target{type,id}, badge, tenant}` for a notification, `{v, id, kind, ask}` for an ask and `{v, clear:[id], badge}` for a clear, where `tenant` is the server's name on central. The badge counts the person's waiting requests and the reviews waiting for them.
- Through central's relay (`RelayPush`, the default, D145): the install's token went to central when the app registered, and the server keeps only central's handle (`rly_…`), which is the token sealed by central for this server: central keeps no copy and opens it at each push. Each push goes by handle to `POST /relay/v1/send`, which tries Apple or Google once and answers as they did. Removing an install, or its session signing out, tells central (`DELETE /relay/v1/devices/{handle}`), which stops counting it. A handle from before 2026-10-27, when central kept the tokens, answers `invalid_device` once and the app registers again when it opens. Central refusing a registration answers the app 503 `push_relay_unavailable` with central's reason.
- With a deployment's own keys (`DirectPush`, D143), Apple and Google as Envoy's `envoy_push.apns` and `envoy_push.fcm` send to them: to Apple an alert with the fallback and `mutable-content`, or a silent `content-available` push for a clear or an ask, the sealed body as `e`, over HTTP/2 with an ES256 provider token kept for 50 minutes and made again once when Apple calls it stale; to Google a data-only message (`e`, `a`, `nid`, `level`, never a `notification` block) with an access token from the service account's signed grant, kept for 50 minutes. A development install goes to Apple's sandbox.
- A provider that is busy or unreachable (429, 5xx) is due again after 5 seconds, doubling to at most an hour, up to 8 tries (Envoy's backoff), tried again in the same background work when due within 25 seconds (after 5, 10 and 20 seconds), and otherwise at the next change or job once due (D59); any other refusal ends the send. A show is not sent once its notification is resolved or older than a day (120 seconds for an ask).
- An install Apple or Google calls dead (Apple's `Unregistered`, `BadDeviceToken`…, Google's `UNREGISTERED`…), one holding what the channel can't use (a relay handle with a deployment's own keys, or a token registered while servers pushed straight, D143, with the relay), or one whose key cannot seal, is removed; the app registers again when it next opens. Envoy marks it disabled instead.
- A server that has not joined central and has no keys of its own records news and sends nothing, and a phone cannot register there (503 `push_relay_unavailable`, `reason: not_configured`, the code Envoy's apps know). With its own keys, Apple needs `platform.http2Fetch` too, which Workers lack, so such a server there sends only to Android. A failed send is logged with its outcome only: never a token, key or text.

Notifications are deleted after 90 days and cleared reconnect notices after a day; finished sends after 7 days ([Storage](storage.md)).

## Known limits and open questions

- Sends are triggered by changes, not polled as Envoy's worker polls `observe.py`, so a change made outside the server (a database edit) sends nothing (D59).
- A lapse shows until the server is next used (D30, D59).
- Checked with a fake relay in `apps/server/tests/notifications.test.ts`, each provider's answers in `apps/server/tests/push.test.ts`, the HTTP/2 fetch against a local server in `packages/runtime-node/tests/http2.test.ts`, and the seal against RFC 8291's example in `packages/core/tests/push-seal.test.ts`; not yet with Envoy's apps and Apple's and Google's own services.
- Central knows each server's installs and when each is pushed to (D145); it never sees what a push says.

## Sources

- `apps/server/src/notifications.ts`, `apps/server/src/push/` (`relay.ts`, the default), `packages/central/src/v1.ts` (`registerDevice`, `sendPush`, `forgetDevice`), `packages/runtime-node/src/http2.ts`, `packages/core/src/push-seal.ts`, `packages/storage/src/notifications.ts` (`NotificationStore`, `PushDeliveryStore`), migration `0020_notifications` on both backends.

## Related pages

- [Permissions](permissions.md)
- [Client API](client-api.md)
- [Sensitive answers from a device](sensitive-data.md)
- [Central protocol](central-protocol.md)
- [Keys that lock connected accounts](keys.md)
- [Decisions](decisions.md) (D30, D59, D143, D145, D230, D231)
