# Client API contract

Embassy is the source of truth for the `/v1` client API contract served to the Embassys iPhone, iPad, Mac, Android, and web apps (decision D28 in [docs/decisions.md](../docs/decisions.md)). Wire compatibility with shipped apps is preserved across `/v1/…`, `/auth/mobile/…`, and `/auth/delegations`.

| Path                         | What it is                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [openapi.json](openapi.json) | OpenAPI schema for the client API paths: `/v1/…`, `/auth/mobile/…`, and `/auth/delegations`.                                                                                                                 |
| [examples/](examples/)       | Normalised responses, one per endpoint the apps decode; [examples/index.json](examples/index.json) names the request and the app model for each.                                                             |
| [catalog/](catalog/)         | Reference catalog bodies: `catalog.json` (`GET /v1/catalog`), `templates.json` (`TemplateOut` for every published contract), and `connectors.json` (each `ConnectorOut` with its `field_labels`).            |
| [embassy.json](embassy.json) | Embassy's status for every operation in `openapi.json`: `served`, `planned: …`, `dropped: …` (with the decision), `hosted: …` (served only by Embassys' own server, not open source, D51), or `deferred: …`. |

`apps/server/tests/contract.test.ts` fails when an operation is missing from `embassy.json`, when an operation marked `served` has no test case, or when a served response does not match the contract's schema and its example's fields.

## Updating the contract

1. Update [openapi.json](openapi.json), [examples/](examples/), and [embassy.json](embassy.json) together while preserving wire compatibility for shipped apps.
2. Regenerate the TypeScript contract types with `pnpm --filter @embassys/contracts generate`.
3. Run `pnpm exec vp test packages/contracts/ apps/server/tests/contract.test.ts` to verify the generated types and every served endpoint response. See [docs/client-api.md](../docs/client-api.md).
