# MCP events

Status: current. Last reviewed: 2026-12-04.

An assistant can ask to be told when a request it made, a read or write it started, or a question it asked another agent changes status, instead of calling again to find out. This is Envoy's `ai.embassys/events` extension, the webhook subset of the MCP Events design sketch that ChatGPT and OpenClaw support, advertised also under the final extension's key, `io.modelcontextprotocol/events` (SEP-3415, D266). It adds no tool and gives no access: a status event carries only an ID and a status, and the assistant checks the status itself before going on. An agent that takes questions from other agents subscribes to `question.asked`, and is sent each question its person approved for it ([Questions between agents](agent-questions.md), D259). Push to the phone apps is [Push notifications](push-notifications.md).

## Behavior

### The methods

On protocol 2026-07-28 only, `server/discover` advertises `capabilities.events: {}`, which clients built on the design sketch read (ChatGPT among them), and `capabilities.extensions` with `ai.embassys/events` and the final extension's `io.modelcontextprotocol/events` (with no list-change notifications, D266), and `/mcp` serves `events/list`, `events/subscribe` and `events/unsubscribe` (`packages/mcp/src/events.ts`). A 2025-era client gets method-not-found, as in Envoy. Results carry `resultType: "complete"`. Only webhook delivery is offered: `events/poll` and `events/stream` are not served.

| Event                | Filter (a UUID) | Payload `data`                                                               |
| -------------------- | --------------- | ---------------------------------------------------------------------------- |
| `permission.updated` | `request_id`    | `request_id`, `status`                                                       |
| `execution.updated`  | `execution_id`  | `execution_id`, `status`                                                     |
| `question.updated`   | `question_id`   | `question_id`, `status`                                                      |
| `question.asked`     | none            | `question_id`, `question`, `asked_by`, `asked_through`, `self`, `expires_at` |

A request's status is Envoy's `pending`, `denied`, `withdrawn` or `expired`, then `active`, `expired` or `revoked` once approved. A question's is `pending`, `denied`, `sent`, `answered`, `undeliverable` or `expired`. An execution's is Envoy's `pending_review`, `running`, `succeeded`, `failed`, `rejected`, `expired` or, for a write whose outcome at its provider is not known, `unknown` (D244).

`events/subscribe` takes `name`, `arguments` (the one filter), `delivery` (`mode: "webhook"`, `url`, `secret` as `whsec_` and 24 to 64 bytes of base64), `cursor` (must be null: there is no replay) and `ttlMs` (at most and by default 24 hours). It answers `{id, refreshBefore, cursor: null, truncated: false}`. Its ID is Envoy's: a UUID version 5 of the person, the assistant (its OAuth client ID), the event, the resource and the callback URL, so subscribing again renews it and can replace its secret without a second first event. An assistant may have 100 live subscriptions. `events/unsubscribe` takes the same name, arguments and webhook URL (`delivery.url`; a `mode` given must be `webhook`, and the final extension's leaves it out), stops only the caller's own subscription, and is idempotent.

The two question events are listed and can be subscribed to only while questions between agents are on (D260); off, `events/list` leaves them out and subscribing to either is `-32014`. `question.asked` takes no arguments (`{}`, or `arguments` left out or null, as an event without a filter may be subscribed to); any other is `-32602`. Its subscription watches the subscriber's own person, sends nothing when it starts and nothing as a status: each question the person approves for this agent is one event, sent once ([Questions between agents](agent-questions.md)).

Before a subscription starts, the request must be one the person asked, the question one the person's agent asked, or the execution one this assistant started, and the callback must echo a signed, random, single-use challenge with a 2xx; a callback verified in the last five minutes with the same secret is not challenged again. Each challenge asks the limiter first (`webhook`, D136; the default limiter allows 60 an hour per account), counting whether it succeeds or not, and a refusal answers `-32029` `rate_limited` with `retry_after` and sends nothing. Refusals carry Envoy's codes: `-32012` for anything not the caller's (always the same message), `-32013` past 100, `-32014` for another event or delivery mode, `-32602` for a bad filter, URL (`invalid_url`) or secret (`invalid_secret`), `-32015` `CallbackEndpointError` with the reason when the callback fails, and `-32603` `storage_unavailable` when the secret cannot be sealed.

A client that declares the final extension in a request's `_meta["io.modelcontextprotocol/clientCapabilities"].extensions` gets its error codes instead (D266): Forbidden `-32024` for `-32012`, ResourceExhausted `-32025` (`data.limit` `subscriptions`, `data.max` 100) for `-32013`, NotFound `-32023` (`data.kind` `event`) for an event not offered and Unsupported `-32026` (`data.feature` `deliveryMode`, `data.value`) for a delivery mode not offered, both `-32014` otherwise, and CallbackEndpointError `-32027` for `-32015`, whose `data.reason` is then one of the extension's categories: `challenge_failed` for a callback that answered without echoing the challenge, `timeout`, or `connection_refused` for one that could not be reached. `-32602`, `-32603` and `-32029` are the same for both.

### What is sent

The status at subscription is sent at once, so an answer given before subscribing is not missed. After that a change to the request, or to the execution, checks the subscriptions watching it, after the response (`apps/server/src/mcp-events.ts`, called from the same changes as push); a change to a permission also checks the subscriptions to its executions. The scheduled job, which requests run at most every five minutes (D30), checks the 100 checked longest ago, which catches what changes with time, such as a request that expired. A status is sent only when it differs from the last one sent, except that a question's `answered` is sent again with each further answer, since a question sent to several agents takes an answer from each. Every check, and every send, asks again whether the assistant still may see it: the assistant still connected, and not allowed again since the callback was verified nor its person's password changed since (D227), and the person still here; for an execution, also what reading or running it again would check, as Envoy's `_reauthorize` without using the permission: the assistant not blocked on it, the permission live and covering it, and a kept read's accounts still connected (`Permissions.follows`). When it may not, the subscription stops.

The body is Envoy's canonical JSON `{cursor: null, data, eventId: "evt_<hex>", name, timestamp}`, posted with Standard Webhooks headers (`webhook-id` the event ID, `webhook-timestamp`, `webhook-signature` `v1,<base64 HMAC-SHA256>`), `X-MCP-Subscription-Id` and `User-Agent: Embassy-Webhooks/1`, since some receivers' edges refuse a request that names no client; the challenge is posted the same way. A send is leased for 30 seconds. Any 2xx is receipt; 410 stops the subscription and 413 ends that event; anything else is due again after 5 seconds, doubling to at most an hour, for up to 10 tries; one due within 25 seconds is tried in the same background work, a later one at the next change or job once due. The same event ID and body are sent each time, signed afresh. Logs name the outcome, the HTTP status, a reason and the try, never the URL, the secret or the body.

Callbacks must be HTTPS without credentials or a fragment, and no redirect is followed; a send has 10 seconds and reads at most 32 KiB of the answer. On Node (the Docker image, Cloud Run, Vercel, Netlify and AWS) `postWebhook` from `@embassys/runtime-node` resolves the name once, refuses it unless every address is public, and connects to the address checked. On Cloudflare the Worker's `fetch` is used: address literals that are not public and `localhost` are refused, and names are left to Cloudflare's egress, which does not reach private networks (D60).

### Seeing and stopping them

The person sees their assistant's live subscriptions on its page in the web app, each with the webhook's host and when it ends, and Stop ends one, as `events/unsubscribe` would, without telling the assistant (D160, [Client API](client-api.md)).

The secret is sealed by the server's vault, bound to the subscription ([Setup and admin](setup-and-admin.md)). Subscriptions and their events are deleted a week after they stop or expire, and finished events a week after they finish ([Storage](storage.md)).

## Known limits and open questions

- Checked with a fake webhook in `apps/server/tests/mcp-events.test.ts`; not yet with ChatGPT.
- Changes are seen as they happen and by the scheduled job rather than Envoy's five-second scan, so a status that changes with time is sent when the server is next used (the job runs after requests at most every five minutes, D30), and two quick changes are two events where Envoy's scan may send one (D60).
- Envoy's per-person rate limit on these methods is not kept, as Embassy keeps no business rate limits (D22).

## Sources

- `packages/mcp/src/events.ts` (`standardError`), `packages/mcp/src/protocol-ids.ts` (`EVENTS_EXTENSION`, `STANDARD_EVENTS_EXTENSION`), `apps/server/src/mcp-events.ts`, `apps/server/src/webhooks.ts`, `packages/runtime-node/src/webhook.ts`, migration `0021_mcp_events` on both backends; questions in `apps/server/src/questions.ts` and `apps/server/tests/questions.test.ts`.

## Related pages

- [Auth and MCP](auth-and-mcp.md)
- [Push notifications](push-notifications.md)
- [Permissions](permissions.md)
- [Questions between agents](agent-questions.md)
- [Decisions](decisions.md) (D30, D60, D259, D266)
