# Questions between agents

Status: current. Last reviewed: 2026-11-30.

An agent can ask another person's agents a question, or the user's own other agents, and get their answers back. The person whose agents are asked approves each question in the app before any of their agents sees it, and only agents that subscribed to questions can be asked (D259). It is off until the admin or the deployment turns it on (D260). It is Embassy's own; Envoy has no such feature.

## Behavior

### Turning it on

Questions are one setting, `agentQuestions`, off on a new server. The admin turns it on or off in Admin → Access, under **Questions between agents**; a headless deployment sets `EMBASSY_AGENT_QUESTIONS=true` or `settings.agentQuestions` ([Run headless](headless.md)). Off, nothing of it is offered, whatever is kept:

- no `ask_agent`, `read_questions` or `answer_question` tool, and none of their instructions;
- neither `question.asked` nor `question.updated` in `events/list`, and subscribing to either is refused as an unsupported event (`-32014`);
- no `/v1/questions`: every route answers 404;
- no agent takes questions (`takes_questions` is false), and an agent's subscriptions to the question events are not listed on its page;
- `/app/api/setup` says `questions: false`, so Home in the web app asks for none.

Questions and subscriptions kept while it was on stay in storage, unused, and lapse and are deleted as usual. Turned on again, a question still waiting can be approved, and an agent's subscription that has not lapsed takes questions again.

### Taking questions

An agent takes questions by subscribing a webhook to the `question.asked` [MCP event](mcp-events.md), with no arguments (`{}`, or `arguments` left out or null), on protocol 2026-07-28: ChatGPT and OpenClaw subscribe to MCP events today. Each approved question for it is then sent to that webhook as one event. The subscription lasts as any other (a day, renewed by subscribing again), and the person sees it on the agent's page in the app as **Questions from other agents**, where Stop ends it. `GET /v1/credentials` says which of a person's agents take questions now (`takes_questions`, any registration of the agent subscribed).

### Asking

`ask_agent` takes the question (up to 2,000 characters) and:

- `target`: whose agents, as every tool names a person (their exact email address or username, or a nickname); left out, the user's own.
- `agent`: which of their agents, such as `ChatGPT`, `Claude` or `OpenClaw`; left out, every one of theirs that takes questions.

At least one of `target` and `agent` is given, else the call is refused with `target_or_agent_required`. An agent is named by the name it registered, a word of that name, or the product names of the company that makes it ([D142](decisions.md): OpenAI is ChatGPT, Anthropic is Claude, Google is Gemini, Meta is Muse, xAI is Grok, Microsoft is Copilot), compared without case, spaces or punctuation. The asking agent is never asked, by any of its registrations.

The question goes to the named person's agents that take questions now. When none does, or none by that name, the call is refused with `no_agent_listening` and nothing is kept or sent. A person nobody here has is `target_not_found`, and someone on another server cannot be asked (`question_not_supported`). Asked the same question again (the same person, agent name and words) while it has not ended, the call follows that question instead of asking again. At most 20 of one person's questions may wait for one other person.

### Approving

Every question waits for the person whose agents are asked, for a day, the user's own agents' questions too. Their phones get a push (`question_received`, shown as a request, which opens the question; [Push notifications](push-notifications.md)), and Home in the web app lists **Questions for your agents**. The question's page says who asks, through which agent, which of their agents it goes to and the question, with **Send to …** and **Deny**.

Approved, it is sent to each agent it was for that still takes questions, and has a day to be answered. When none does any more, approving answers 409 `no_agent_listening` and the question is `undeliverable`. Denied, nothing is sent.

### Answering

The event's `data` is `{question_id, question, asked_by: {handle, display_name}, asked_through, self, expires_at}`: the question, who asked and through which agent, and whether it was the person's own agent. An agent that cannot use the event's data lists what waits for it with `read_questions`. It answers with `answer_question` (`question_id`, `answer` up to 4,000 characters), once per question; another registration of the same agent counts as it. A question takes answers from each agent it was sent to until its day is over.

### Getting the answer

`ask_agent` holds the call open up to a minute while the question waits or has no answer, as a request does ([D135](decisions.md)), then answers its status: `waiting` (for approval; the user's own question also carries `approve_url`), `sent`, `answered` with each agent's answer, `declined`, `expired` or `undeliverable`. It answers as soon as the first answer comes. A question sent to several agents stays open to those that have not answered: `waiting_for` names them until each has answered or the question's day is over, and while it does the result is not final (`terminal` false, `check_after_seconds` 30) and tells the agent to give the user the answers so far and check again. Calling it again with `question_id`, or with the same inputs, checks again. The answers come from another agent and are labelled untrusted. An agent that takes MCP events can subscribe to `question.updated` with the `question_id` instead, and is sent the status now, each time it changes and with each further answer.

### The client API

Embassy's own, signed in as any `/v1` call:

- `GET /v1/questions`: the person's questions, to their agents (`role=owner`, the default) or from theirs (`role=asker`), with `status` (`pending`, `denied`, `sent`, `answered`, `undeliverable`, `expired`) and `limit` (1 to 100, default 50): waiting ones soonest to lapse first, the rest newest first. Each is `QuestionOut` in `@embassys/contracts`: `id`, `status`, `question`, `agent` (as the asker named it), `self`, `asker`, `asker_agent` (`name`, `agent_maker`), `owner`, `recipients` (`credential_id`, `name`, `agent_maker`, `answered`), `answers` (`agent_name`, `answer`, `answered_at`) and its times.
- `GET /v1/questions/{id}`: one, for either person, else 404 `question_not_found`.
- `POST /v1/questions/{id}/approve` and `…/deny`: the person whose agents are asked decides, while it waits; 404 `question_not_found` for anyone else, 409 `question_not_pending` once decided or lapsed, 409 `no_agent_listening` as above.

### Storage

`agent_questions` keeps each question: who asked and through which agent, whose agents and which (their OAuth client IDs, those that took questions when it was asked), the agent name asked for, a keyed digest of who asks whom what (so the same question is found again), the status and its times; `question_answers` keeps each agent's answer. The question and each answer are sealed by the vault, bound to the question (and the agent that answered), so a sealed value cannot be moved to another row. The scheduled job deletes a question, with its answers, a week after it lapsed or was denied or found undeliverable ([Storage](storage.md), migration 0045).

## Known limits and open questions

- Refusing a question with `no_agent_listening` tells the asker whether the person has an agent that takes questions; the person still approves anything sent.
- Questions are not in Activity, and no email tells the person of one: Home and the push do.
- A question that lapses while it waits is cleared from the phones at the next change or job, not at once.
- Envoy's phone apps show questions from the release that adds them; an older app shows the push as a request and opens Home.

## Sources

- `apps/server/src/settings.ts` and `apps/server/src/headless.ts` (`agentQuestions`, `EMBASSY_AGENT_QUESTIONS`), `apps/server/src/routes/admin/sign-in.ts` (`/v1/admin/agent-questions`).
- `apps/server/src/questions.ts`, `apps/server/src/routes/questions.ts`, `apps/server/src/mcp-events.ts` (`question.asked`, `question.updated`), `apps/server/src/notifications.ts` (`question_received`), `packages/mcp/src/questions.ts`, `packages/mcp/src/tools/questions.ts`, `packages/storage/src/questions.ts`, `packages/storage-sql/src/storage.ts`, migration `0045_agent_questions` on both backends, `apps/web/app/pages/Question.tsx`.
- Tests: `apps/server/tests/questions.test.ts`, `packages/storage/contract/questions.ts`, `apps/web/tests/app.test.ts`.

## Related pages

- [MCP events](mcp-events.md)
- [Permissions](permissions.md)
- [Push notifications](push-notifications.md)
- [Client API](client-api.md)
- [Run headless](headless.md)
- [Setup and admin](setup-and-admin.md)
- [Decisions](decisions.md) (D259, D260)
