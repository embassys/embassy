# Auto

Status: current. Last reviewed: 2026-12-04.

Auto is a fourth setting for a tool on a person's own accounts, beside Allowed, Ask each time and Blocked ([Permissions](permissions.md#tools-on-your-own-accounts-d263), D263). A call by one of the person's own agents of an email or calendar tool set to Auto runs at once when the server judges it low-risk, and otherwise waits for them as Ask each time does (D264). Someone else's data never uses it. It is off until the admin or the deployment turns it on. It is Embassy's own; Envoy has no such setting.

## Behavior

### Turning it on

Auto is one setting, `autoApproval`, off on a new server. The admin turns it on or off in Admin → Access, under **Auto-approval** (`POST /v1/admin/auto-approval/on|off`); a headless deployment sets `EMBASSY_AUTO_APPROVAL=true` or `settings.autoApproval` ([Run headless](headless.md)). Off:

- no tool offers it: each tool's `choices` leaves out `auto`, and setting it is refused with 422 `auto_unavailable`;
- a tool already set to Auto shows as Ask each time (`state` is `ask`) and works as Ask each time, its setting kept for when Auto is on again;
- the MCP instructions say nothing of it;
- `/app/api/setup` says `auto_approval: false`.

On, the email and calendar tools offer it (`choices` is `allowed`, `auto`, `ask`, `blocked`); every other tool keeps the three, and setting it on one of them is refused with `auto_unavailable` ([Client API](client-api.md#served)). The MCP instructions then ask agents to give `purpose` on every call, one honest sentence of why: it is the reason the judge checks a call against. No tool's inputs change.

### How a call is decided

`Auto.decide` (`packages/core/src/permissions/auto.ts`) decides a call once, when it reaches one of the person's accounts set to Auto for its tool (`AutoSource` in the gate); a call that reaches none is never decided. Every step is code except the judge's answers, and any doubt or failure asks:

1. **Caps.** At most 60 approvals an hour for one agent of the person's, and 5 of them sends; past either, the call asks. Every approval counts, one reused for a further page too. An approval counts as soon as it is made, before its use reaches the access log, and the check and the count happen with no wait between them, so calls decided at the same moment cannot all pass on one count. That holds within one server process; on a deployment with several, calls decided at the same moment on different processes count only once logged.
2. **Always asks.**
   - A mail search for sign-in codes, passwords, banking, payslips, health or tax mail, by its words, by words that follow each other ("sign-in", "one time", "2-step"), or by the parts of a sender's address (`security@…`, `accounts.…`), accents and case aside.
   - A mail search naming a sender that mails automatically (`noreply@…`, `notifications@…`, `alerts@…`), as sign-in codes and resets come.
   - A mail search kept to nothing but dates or exclusions, or spanning more than a year.
   - A send to someone the person has not written to: no email from one of the person's own addresses (their accounts' labels) to them at least a day old. Mail from them is not enough, as anyone can email the person first.
   - A send whose body quotes other mail (a line starting `>`, "On … wrote:", "Original Message", a `From:` line), or that is longer than the judge reads (4,000 characters), as the judge must read all of what is sent; the same length for an event's title, description and the other text of an event.
   - Deleting an event, changing an event with guests (who would be told), and changing an event the account has not got.
3. **Low-risk reads, approved with no further check.**
   - A calendar read of busy times only (`show_titles` false), which returns only when the person is busy.
   - A mail search every part of which is kept to senders, by their full address, who have emailed the person at least a day before (up to five), never the person's own address. The search is checked as parsed, so `from:noor@example.com OR invoice`, and `from:noor@example.com invoice` (terms with no operator are alternatives), are not kept to Noor. "At least a day" is checked as mail up to midnight UTC two days ago, as a date search reads whole days.
4. **The judge.** Anything else is asked of the deployment's judge, with the agent's `purpose` (a call without one asks), the call's own inputs and the facts worked out above. A mail search reaches it only kept within a year of today, by a date range with a start (`date:[2026-11-01 TO *]`); one without asks. It answers four questions as probabilities: does the call fit the reason, does it hold sensitive data, does its text carry instructions aimed at an AI, and how risky it is (low, medium or high). The call is approved only when it fits (at least 0.6), clearly holds no sensitive data (at most 0.1), likely carries no text aimed at an AI (at most 0.3) and is low with a confidence of at least 0.8 (`AUTO_THRESHOLDS`); an answer that is not a probability from 0 to 1 asks. With no judge set up, on an error, or after 5 seconds, it asks.

The facts in steps 2 and 3 are read from the person's own accounts as their own preview of a request reads (`Access.preview`): nothing is kept or logged, and nothing of it leaves the server; the judge gets only yes, no and counts. A decision for the same call (the same agent, tool, accounts, inputs other than a page's cursor and size, and reason) is reused for ten minutes, so a further page is not decided again; a failure is not reused.

### The judge

The judge is TypeSafe's Jev, set up by the deployment's `EMBASSY_JEV_API_KEY` (`apps/server/src/jev.ts`): one System One request (`POST https://api.typesafe.ai/v1/systemone`, model `jev-latest`) per call with the four questions. `EMBASSY_JEV_URL` and `EMBASSY_JEV_MODEL` name another endpoint, such as a proxy, or another model. A deployment without a key approves only the low-risk reads and asks about the rest.

Jev reads what the agent sent and the server's facts, never anything read from the person's accounts:

| Sent to the judge                                                                                                                                               | Never sent                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| The tool's name and the call's inputs: a search, a send's recipient, subject and body, an event's title, times, time zone and description, a change to an event | Mail, events or documents read from the accounts: a send that quotes earlier mail asks before anything is sent to the judge |
| The agent's `purpose`                                                                                                                                           | Names or addresses taken from the mailbox or contacts                                                                       |
| Yes/no facts and counts: whether the person wrote to the recipient before, sends this hour, whether an event has guests                                         | An event as it is in the calendar before a change                                                                           |

Jev answers with probabilities, so nothing it reads can write the decision or the note the person sees, which are the server's own words (`AUTO_NOTES`). The inputs it reads are still personal data the deployment sends to TypeSafe ([Sensitive data](sensitive-data.md)).

### What the person sees

- **Approved.** The call runs as Allowed does. Its access log entry keeps the tool and the server's note (`access_log.auto`, migration 0047), and Activity shows it as `auto_approval` (`tool_id`, `tool`, `note`): "Busy times only", "Mail only from people who have emailed you before", "Routine, and fits the reason your agent gave". The web app says **Approved by** the server's name with the note, and **Don't auto-approve this again** sets that tool for that agent on that account to Ask each time (`PUT /v1/credentials/{id}/tools/{connection_id}/{tool}`). A read it approved opens its records without asking again (`get_record_details`); an attachment in it asks (`get_attachment_download` holds it for the person), as Auto never approves a file. A use the person approved, a write held for another account included, is never logged as the server's.
- **Asked.** The call waits as Ask each time does. A read asks the person before anything is read (D267): a request of their own, approved for that read alone, whose `asked_because` carries the tool, the account and the server's `note` ("The search reaches too much of your mail", "It didn't clearly fit the reason your agent gave"); nothing is read from the account until they approve it. A write is held to confirm; it keeps what Auto decided (`template_executions.request_meta.auto`), and its review's `asked_because` carries the `note` ("You haven't emailed the recipient before", "The email quotes other mail"). The web app says "Asked because **Send email** is set to Auto on … and the server wasn't sure: …", on the request page for a read and the review for a write.
- **The judge's scores (D268).** Where the judge was asked, its four answers are kept with the decision as `scores` (`fits`, `sensitive`, `injected`, `risk` with its level and confidence; null for anything not a number): in the access log's `auto` for an approved call, in a held write's decision, and in a read's request's `asked_because`. They hold no inputs and nothing read from the accounts, and the client API leaves them out; they are there to tune `AUTO_THRESHOLDS` against real calls. A decision a rule made before the judge has none.

### Apps made before Auto

`GET /v1/credentials/{id}/data-access`, which answers a kind of data as the strictest of its reads, reads Auto as Ask each time. An app that does not read `choices` offers the three it knows; a tool whose `state` is `auto` it shows as the service names it.

## Known limits and open questions

- The judge's answers are probabilities from a model; it is reliable on one decision with the facts before it and weaker where an answer depends on combining many records, so the server works out the facts and passes them as yes or no. The thresholds are starting values: on a first set of made-up calls, Jev's "fits" for plainly routine ones ranged from 0.2 to 0.97, hence 0.6, and its "injected" for harmless ones from 0.06 to 0.75 against 0.64 to 0.99 for text that was aimed at an AI, hence 0.3. At these bars 17 of 32 routine calls were approved and none of 24 risky ones.
- A known sender, for a search, is anyone who emailed the person at least a day before, shops and newsletters included; a send needs the person to have written to the recipient.
- A sender's display name is not checked: a provider's `from:` search may match it as well as the address.
- The caps count every approved use, a further page of a read included.
- A tool set to Auto on some of a permission's accounts and Allowed on others is decided once for the call; an approval is recorded against the whole use.
- Auto covers the person's own agents only. Whether busy times may be approved for other people's agents is open.
- The rules (sensitive words, the caps, a year of mail) are fixed in code; a person cannot write their own.

## Sources

- `packages/core/src/permissions/auto.ts` (`Auto`, `autoFor`, `AUTO_NOTES`, `AUTO_THRESHOLDS`, `sendersOf`, `quotesMail`), `packages/core/src/permissions/gate.ts` (`ownLimit`, `autoAccounts`, `AutoSource`), `broker.ts`, `write-reviews.ts`, `writes.ts`, `kept-reads.ts`, `access.ts` (`RunCall.auto`).
- `apps/server/src/jev.ts`, `apps/server/src/env.ts` (`EMBASSY_JEV_*`), `apps/server/src/settings.ts` and `headless.ts` (`autoApproval`, `EMBASSY_AUTO_APPROVAL`), `apps/server/src/connections-api.ts` (`toolChoices`, `shownState`, `checkAuto`), `routes/activity.ts`, `routes/reviews.ts`, `routes/admin/sign-in.ts`, `packages/mcp/src/server.ts` (`AUTO_INSTRUCTIONS`).
- Storage: `packages/storage/src/permissions.ts` (`AutoDecision`), `access-log.ts`, `executions.ts`; migration `0047_auto_approval` on D1 and Postgres.
- Tests: `packages/core/tests/auto.test.ts`, `apps/server/tests/auto-approval.test.ts`, `apps/server/tests/jev.test.ts`, the storage contract (`packages/storage/contract/executions.ts`, `permissions.ts`), `apps/web/tests/app.test.ts`.
- [TypeSafe System One API](https://docs.typesafe.ai/api/system-one.md).

## Related pages

- [Permissions](permissions.md#tools-on-your-own-accounts-d263)
- [Client API](client-api.md)
- [Run headless](headless.md)
- [Setup and admin](setup-and-admin.md)
- [Sensitive data](sensitive-data.md)
- [Web app](web-app.md)
