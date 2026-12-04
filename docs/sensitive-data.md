# Sensitive answers from a device

Status: current. Last reviewed: 2026-12-04.

Some answers come from a device the owner carries and must never be readable where the server keeps its data: a location reading, the events a device calendar released. The server has no Redis (or other store that forgets on its own), and anything written to D1 or Postgres survives deletion in point-in-time restore and backups. So these answers are stored only as ciphertext, encrypted by the server as they arrive to a key the server never keeps. The key travels inside the `request_id` the assistant gets back, so the reading can be fetched later by the same conversation and by nobody else (decision D19). Location and the device calendar are built (`packages/core/src/devices.ts`, `apps/server/src/routes/devices.ts`, `packages/connector-device`); the push that wakes the phone is not.

## Behavior

### Who holds what

| Party                        | Holds                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| Database (and its backups)   | The ask (who asked, which device, when, status), the public key, the encrypted answer               |
| Embassy server               | The plain answer in memory while it encrypts it; the private key in memory while one tool call runs |
| The owner's device           | The plain answer, which it sends to the server over HTTPS                                           |
| The assistant's conversation | The `request_id`, which carries the private key, and the plain answer the tool returned             |

The server's own keys (the deploy secret and the vault it unwraps) cannot open an answer, so neither can someone holding the database, a backup or the server's settings.

### A read, step by step

1. **Ask.** An assistant calls the tool (for example `read_location`) without a `request_id`. After the permission check, the server creates a per-ask key pair—hybrid X25519 + ML-KEM-768 (`v2`, derived from a 32-byte seed) when WebCrypto supports ML-KEM-768 natively, falling back to X25519 (`v1`) otherwise—and writes the ask (`device_asks`) with only the public key, for the one device the permission is bound to. Envoy also sends a silent push here; Embassy does not send pushes yet, so the phone finds its asks with `GET /v1/location/asks` or `GET /v1/calendar/asks` when its app opens.
2. **Answer.** The device fetches the ask, takes the reading (after the owner approves it on the device, when the permission says to check each result first), and posts it in plain JSON, as Envoy's apps do. The server encrypts it to the ask's public key at once and stores only the ciphertext. The first answer wins; later ones are refused.
3. **Return.** The call waits up to 20 seconds for the answer (`deviceWaitMs`; Envoy waits 25 and then fails with `location_unavailable`), checking after 1, 2 and 4 seconds, then every 5, or when the deployment's `scale.decisions` hears the answer; a hold the deployment's limiter refuses (`wait`) returns waiting at once (D135). If it arrives, the server decrypts it in memory and returns the reading with the `request_id`. If not, it returns `status: waiting`, `stage: execution`, with the `request_id` and "Waiting for <name>'s device to answer". Either way the private key leaves the server's memory when the call ends. Not answered yet is a result, not a failure (`DeviceWaiting` from `Devices`, `RunWaiting` from `Access.attempt`): nothing is written to the access log for it, and the answer is logged when a call returns it.
4. **Fetch later.** The assistant calls the tool again with the `request_id`, minutes or days later. The server takes the private key out of it, checks that it matches the ask's public key, that the caller is the same person and assistant, and that the permission still covers the call (else `permission_inactive`), without using it again, decrypts the stored answer in memory and returns it. Without a `request_id`, a call always takes a new reading.

Agents need no cryptography and no support from their platform: the `request_id` is an opaque string they pass back unchanged, so this works with any MCP client, CLI or personal agent. Where the agent keeps it (its conversation, its memory, a CLI session) is up to the agent.

### The device calendar

`read_calendar` and `write_calendar` on a phone's calendar work the same way, with Envoy's asks (`{kind, window, fields, event}`, read by the phone with `GET /v1/calendar/asks/{id}`), plus Embassy's `review`, `requester` and `assistant` (D54):

- **A read** asks once for the whole window, with the fields the read shows (all of them, or `id`, `time` and `status` for busy times only). The phone answers with up to 500 events; the server checks them as Envoy's `checked_records` does (only the asked fields, events outside the window dropped, ordered by start, long text cut) and encrypts the whole list as one answer, at most 1.4 MB so that it fits a D1 row once encrypted (else `calendar_answer_invalid`). Pages come from that one answer: the next page's cursor carries the ask's handle inside the server's sealed cursor (D44), so a further page reads the same answer again and the phone is asked once per read. A `request_id` follow reads it again only for the same range; a call for another range is refused. The phone may answer `calendar_not_allowed`, `calendar_not_chosen` or `calendar_unavailable` instead, and the read fails with that code.
- **A new event** is asked as Envoy's `create_ask` (title, start, end, time zone, description) and runs when the owner confirms it, like every write on another person's account. A change must not happen after the call that made it has given up, so a phone that has not answered within the wait has its ask withdrawn and the write fails with `calendar_unavailable`, as in Envoy; a phone that answers just before the withdrawal wins and the event stands. The receipt is Embassy's `write_calendar` output (`status`, `event_id` and the event as asked).
- **Checked on the phone first (D54):** when the owner chose to approve each result (`guardrails.before_release` on approving), or their own assistant is set to Ask me on their own data, a read's ask carries `review: true`. The server reads nothing for it. The phone reads its calendar, shows the owner the events with who asked (`requester`, the person, and `assistant`, its name), and answers with them only once the owner approves; declining answers `calendar_declined`, and the read fails with that code. The assistant gets `waiting` until then, and the answer is released as it arrives, as any answer is. Only the phone that holds the calendar is asked: each phone is its own account, and the permission names the ones it covers. Someone else's Ask me on a phone read is refused (`result_unavailable`), since that holder never sees the owner's phone. On any other account the read is held on the server for the owner instead (D55, [Permissions](permissions.md#built-so-far)); a permission covering a phone's calendar and another account together cannot be checked (422 `review_not_available`).
- **With other accounts:** a read of a Google calendar and a phone together does not wait for the phone: one that has not answered in time has its ask withdrawn and is left out of that page with `calendar_unavailable`, as any failing account is.

### The `request_id`

`base64url(version ‖ ask id ‖ X25519 private key ‖ checksum)`, 71 characters, where a request's own `request_id` is a UUID. A garbled copy fails its checksum, and an id with another ask's key fails the key-to-public-key match; both answer `not_found`, as an unknown request does. It must never be written anywhere by the server: not in logs, the access log, error messages or analytics. MCP tool arguments travel in the request body, so ordinary access logs do not see it. The access log records each time an answer is returned, with its outcome, never the handle or the reading.

### Encryption

When the runtime's WebCrypto supports `ML-KEM-768` natively (Node 24.7+, Cloudflare Workers with modern WebCrypto), each ask generates a 32-byte seed that derives both an X25519 key pair and an ML-KEM-768 key pair via HKDF-SHA-256 (`v2`, D270). Each answer combines an ephemeral X25519 shared secret with an ML-KEM-768 encapsulated shared secret through HKDF-SHA-256 and seals the JSON with AES-256-GCM bound to the ask id, owner and device. The `request_id` stays 71 characters because it carries the 32-byte seed. On runtimes without native ML-KEM-768, and for existing `v1` asks, the server uses X25519 with HKDF-SHA-256 and AES-256-GCM (HPKE base mode without framing, RFC 9180). Only the server encrypts and decrypts, with native WebCrypto; the apps need no cryptography and keep Envoy's calls.

### Retention

An ask and its encrypted answer are deleted after 7 days (later an owner setting), when the grant is revoked, or when the device is disconnected. Keeping the ciphertext longer exposes nothing, because only the conversation can open it. Expired asks are deleted by the scheduled job and by the next ask; revoking the permission deletes its asks at once, and disconnecting the device deletes them with it.

### Compared with Envoy

Envoy kept the ask and answer in Redis for 120 s and the released reading in plain text for 600 s, and the call polled Redis for up to 25 s. This design needs no Redis, keeps nothing readable at rest, lets a slow phone or a slow agent still get the answer, and keeps Envoy's `request_id` meaning for `read_location`: with it, that request's reading; without it, a new one.

## Known limits and open questions

- It protects data at rest, not from a hostile running server: the server sees the answer when the phone posts it and when it decrypts during a call, so code running on it could keep a copy. Encrypting all the way to the assistant would need clients that can decrypt, which MCP clients cannot.
- A lost `request_id` (new conversation, trimmed context) loses that reading; asking again takes a new one.
- Anyone who has both the `request_id` and the grant's credentials can read the answer. The assistant's provider sees the reading in the conversation anyway.
- A phone is woken by a silent push to answer (D59, D145); one that isn't woken answers when its app is opened, so an assistant often gets `waiting` first.
- An ask stays answerable for 7 days, where Envoy's lapses after 120 seconds, so a phone opened a day later answers with where it is then. Envoy's apps check that a position is at most 5 minutes old, which still holds.
- Following a handle that already returned the answer logs it again in the access log. Each answer returned is logged as one record, so Activity says the location was seen; until 2026-10-23 it was logged as none, and the apps said it "could not find" where the person was.
- A phone calendar read is checked on the phone, not in the web app, and only by the owner (D54); someone else's Ask me on a device read, and any check of a location reading, are refused (`result_unavailable` and `review_not_available`). Envoy checks a device calendar read in its apps from a plain copy in Redis. The owner's preview of a location request is `unavailable` rather than asking the phone. A device read is never kept (D37), so a read of Google and a phone together is not kept either, and its follows and record details are not available.
- WebCrypto X25519 is tested on Node; on Cloudflare Workers and the other runtimes it has not been checked yet.
- A device calendar's answer is one ciphertext of up to 1.4 MB; a calendar with very long descriptions over 30 days could pass that and be refused. Not seen yet.
- With a device calendar on the server, `read_calendar` on your own account waits for you to connect one even when the admin has not set up Google, since a phone needs no setup.

## Sources

- Code: `packages/core/src/devices.ts`, `apps/server/src/devices-api.ts`, `packages/connector-device/src/index.ts`; `apps/server/src/calendar-answers.ts`; tests `packages/core/tests/devices.test.ts`, `apps/server/tests/location.test.ts`, `apps/server/tests/device-calendar.test.ts`
- [RFC 9180, HPKE](https://www.rfc-editor.org/rfc/rfc9180)
- [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## Related pages

- [Storage](storage.md)
- [Central protocol](central-protocol.md)
- [Decisions](decisions.md)
