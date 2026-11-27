# Agent evals

Status: current. Last reviewed: 2026-10-17.

Unit and flow tests prove the tools work. Evals check that a real assistant using them gets the right answer: it calls `read_calendar` when it should and not otherwise, asks for a time window that covers the question, passes refusals on with the connect link, and states the facts correctly. They run as the `claude-api` and `openai-api` clients of the on-demand live run (see [End-to-end test matrix](test-matrix.md) and [Live testing](live-testing.md)), borrowing mcp-use's practices without adopting its framework.

## Behavior

- **Real clients.** Claude is asked through the Messages API MCP connector and OpenAI through the Responses API MCP tool, so each provider's own MCP client connects to a deployed server with a real access token (`apps/live/src/agents/`).
- **Real data with known answers.** The runner writes three events to the Google test account's calendar for the following days and removes them afterwards, so expectations are exact.
- **Cases as data.** `apps/live/src/cases.ts`: the question, whether the tool must be called, the instants its window must cover, and words the answer must or must not contain.
- **Deterministic scoring only.** `apps/live/src/score.ts` decides every result. When a Claude key is set, a model writes a short note on each failed run for the reader; it never changes a result.
- **Repeat runs.** Each case runs `LIVE_RUNS` times (3 by default). A case passes only when every valid run passed (pass^k). Rate limits, provider errors and refusals make a run invalid and leave it out of the counts.
- **Recorded.** Each run writes `report.md` and `transcripts.json` under `test-results/live/`.

## Known limits and open questions

- Results are not stored across runs yet, so tool description changes are compared by hand.
- Models are configurable (`LIVE_CLAUDE_MODEL`, `LIVE_OPENAI_MODEL`); which to standardize on is open.
- Agent cases need a public server, so they run only on deployed providers.

## Sources

- `apps/live/src/cases.ts`, `apps/live/src/score.ts`, `apps/live/src/agents/`, `apps/live/src/report.ts`
- `apps/live/tests/score.test.ts`

## Related pages

- [End-to-end test matrix](test-matrix.md)
- [Live testing](live-testing.md)
- [Testing](testing.md)
- [Decisions](decisions.md)
