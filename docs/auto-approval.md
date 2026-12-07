# Auto

Status: current. Last reviewed: 2026-12-07 (D279).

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

`Auto.decide` (`packages/core/src/permissions/auto.ts`) decides a call once, when it reaches one of the person's accounts set to Auto for its tool (`AutoSource` in the gate); a call that reaches none is never decided. Every step is code except the judge's answers (D264, D269):

1. **Caps.** At most 60 approvals an hour for one agent of the person's, and 5 of them sends; past either, the call asks. Every approval counts, one reused for a further page too. An approval counts as soon as it is made, before its use reaches the access log, and the check and the count happen with no wait between them, so calls decided at the same moment cannot all pass on one count. That holds within one server process; on a deployment with several, calls decided at the same moment on different processes count only once logged.
2. **Approved before.** A read the person approved when it was asked of them first (D267) runs again for 30 days (`APPROVED_BEFORE_DAYS`): the same call (the same tool and inputs, by the call's key), from the same agent, approved and not taken back, on every account the call reaches now (`PermissionStore.approvedSince`). Only reads: the same send or the same new event again is more likely a duplicate, and decides as below.
3. **Always asks.**
   - A mail search for sign-in codes, passwords, banking, payslips, health or tax mail, by its words, by words that follow each other ("sign-in", "one time", "2-step"), or by the parts of a sender's address (`security@…`, `accounts.…`), accents and case aside.
   - A send to someone the person has not written to: no email from one of the person's own addresses (their accounts' labels) to them at least a day old. Mail from them is not enough, as anyone can email the person first.
   - Text longer than the judge reads (20,000 characters): a send's own words, an event's title, description and the other text of an event.
   - Deleting an event, changing an event with guests (who would be told), and changing an event the account has not got.
4. **Approved with no judge.**
   - A calendar read of busy times only (`show_titles` false), which returns only when the person is busy.
   - A mail search every part of which is kept to senders, by their full address (up to five), whom the person has written to from one of their own addresses, in mail at least a day old, never the person's own address. The search is checked as parsed, so `from:noor@example.com OR invoice`, and `from:noor@example.com invoice` (terms with no operator are alternatives), are not kept to Noor. "At least a day" is checked as mail up to midnight UTC two days ago, as a date search reads whole days.
   - An event added (`calendar.write`, which never invites anyone) by an agent that read the person's mail in the last hour (`MAIL_READ_MS`): a search of theirs that succeeded, approved by anyone. The server keeps nothing it read, so it cannot see which email the event came from, only that the agent had just read mail.
5. **The judge.** Anything else is asked of the deployment's judge, with the agent's `purpose` ("(none given)" when there is none), the call's own inputs and the facts worked out above. A mail search goes with whether it names a sender that mails automatically (`noreply@…`, `notifications@…`, `alerts@…`), whether it is kept by dates or exclusions alone, and how many days of mail it reaches (`all` with no start). A send that quotes other mail (a line starting `>`, "On … wrote:", "Original Message", a `From:` line) is judged on its own words, the lines before the mail it quotes without any quoted with `>`, with the fact that it quotes mail: the quoted mail is sent as written but never reaches the judge. The judge answers four questions as probabilities: does the call fit the reason, does it hold sensitive data, does its text carry instructions aimed at an AI, and how risky it is (low, medium or high). The call is approved unless it may hold sensitive data (above 0.3, D279), may carry text aimed at an AI (above 0.5) or is high-risk (`AUTO_THRESHOLDS`); low and medium risk pass, and whether it fits the reason is kept with its scores but decides nothing. An answer that is not a probability from 0 to 1, or a risk level it does not know, asks. With no judge set up, on an error, or after 5 seconds, it asks.

The facts in steps 3 and 4 are read from the person's own accounts as their own preview of a request reads (`Access.preview`): nothing is kept or logged, and nothing of it leaves the server; the judge gets only yes, no and counts. Whether the agent read mail is read from the access log, which holds no mail. A decision for the same call (the same agent, tool, accounts, inputs other than a page's cursor and size, and reason) is reused for ten minutes, so a further page is not decided again; a failure is not reused.

### The judge

The judge is TypeSafe's Jev, set up by the deployment's `EMBASSY_JEV_API_KEY` (`apps/server/src/jev.ts`): one System One request (`POST https://api.typesafe.ai/v1/systemone`, model `jev-latest`) per call with the four questions. `EMBASSY_JEV_URL` and `EMBASSY_JEV_MODEL` name another endpoint, such as a proxy, or another model. A deployment without a key approves only the low-risk reads and asks about the rest.

Jev reads what the agent sent and the server's facts, never anything read from the person's accounts:

| Sent to the judge                                                                                                                                                                                                                                      | Never sent                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| The tool's name and the call's inputs: a search, a send's recipient, subject and the body's own words, an event's title, times, time zone and description, a change to an event                                                                        | Mail, events or documents read from the accounts: the mail a send quotes is left out of what the judge reads |
| The agent's `purpose`                                                                                                                                                                                                                                  | Names or addresses taken from the mailbox or contacts                                                        |
| Yes/no facts and counts: whether the person wrote to the recipient before, whether a send quotes mail, sends this hour, whether an event has guests, whether a search names an automated sender or is kept by dates alone and how many days it reaches | An event as it is in the calendar before a change                                                            |

Jev answers with probabilities, so nothing it reads can write the decision or the note the person sees, which are the server's own words (`AUTO_NOTES`). The inputs it reads are still personal data the deployment sends to TypeSafe ([Sensitive data](sensitive-data.md)).

### What the person sees

- **Approved.** The call runs as Allowed does. Its access log entry keeps the tool and the server's note (`access_log.auto`, migration 0047), and Activity shows it as `auto_approval` (`tool_id`, `tool`, `note`): "You approved this same request before", "Busy times only", "Mail only from people you have emailed", "An event on your own calendar, added after your agent read your mail", "Checked: not high-risk, and nothing sensitive". The web app says **Approved by** the server's name with the note, and **Don't auto-approve this again** sets that tool for that agent on that account to Ask each time (`PUT /v1/credentials/{id}/tools/{connection_id}/{tool}`). A read it approved opens its records without asking again (`get_record_details`); an attachment in it asks (`get_attachment_download` holds it for the person), as Auto never approves a file. A use the person approved, a write held for another account included, is never logged as the server's.
- **Asked.** The call waits as Ask each time does. A read asks the person before anything is read (D267): a request of their own, approved for that read alone, whose `asked_because` carries the tool, the account and the server's `note` ("The search looks for sign-in codes, passwords, banking, health or tax mail", "It looked high-risk"); nothing is read from the account until they approve it. A write is held to confirm; it keeps what Auto decided (`template_executions.request_meta.auto`), and its review's `asked_because` carries the `note` ("You haven't emailed the recipient before", "It may contain sensitive information"). The web app says "Asked because **Send email** is set to Auto on … and the server wasn't sure: …", on the request page for a read and the review for a write.
- **The judge's scores (D268).** Where the judge was asked, its four answers are kept with the decision as `scores` (`fits`, `sensitive`, `injected`, `risk` with its level and confidence; null for anything not a number): in the access log's `auto` for an approved call, in a held write's decision, and in a read's request's `asked_because`. They hold no inputs and nothing read from the accounts, and the client API leaves them out; they are there to tune `AUTO_THRESHOLDS` against real calls. A decision a rule made before the judge has none. Since D269 the scores decide on `sensitive`, `injected` and the risk level only; `fits` and the confidence are kept to see whether they should.

### Apps made before Auto

`GET /v1/credentials/{id}/data-access`, which answers a kind of data as the strictest of its reads, reads Auto as Ask each time. An app that does not read `choices` offers the three it knows; a tool whose `state` is `auto` it shows as the service names it.

## Known limits and open questions

- The judge's answers are probabilities from a model; it is reliable on one decision with the facts before it and weaker where an answer depends on combining many records, so the server works out the facts and passes them as yes or no. The bars are starting values (D269): until then the judge had to find a call fitting its reason (0.6), clearly not sensitive (0.1), unlikely aimed at an AI (0.3) and low-risk with a confidence of 0.8, which with the rules before it approved almost nothing a person's agents did. On a first set of made-up calls, Jev's "injected" for harmless ones ranged from 0.06 to 0.75 against 0.64 to 0.99 for text aimed at an AI, so at 0.5 some harmless calls ask and some text aimed at an AI may pass; the kept scores (D268) are there to tune it. The sensitive bar was 0.1 for a day (D273) and is 0.3 (D279): an ordinary search scores well below it, and one the judge finds fairly likely to hold sensitive data asks.
- The judge sees the request, never what it returns: a wide search, or one of automated mail, is judged by its words, and a search that names no sensitive word can still return a sign-in code.
- An event added after the agent read mail is approved without the judge: an email that tells an agent to add an event, with a link in it, can put one on the person's own calendar, inviting no one.
- A send's quoted mail is sent as written and never judged; the recipient is someone the person wrote to before.
- A read approved before counts for the agent that asked it: when two agents ask for the same read at once, they join one request, and its approval counts for the first.
- Someone the person emailed, for a search, is anyone they wrote to from one of their accounts at least a day before.
- A sender's display name is not checked: a provider's `from:` search may match it as well as the address.
- The caps count every approved use, a further page of a read included.
- A tool set to Auto on some of a permission's accounts and Allowed on others is decided once for the call; an approval is recorded against the whole use.
- Auto covers the person's own agents only. Whether busy times may be approved for other people's agents is open.
- The rules (sensitive words, the caps, 30 days of approvals, an hour after reading mail) are fixed in code; a person cannot write their own.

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
