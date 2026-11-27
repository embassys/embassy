# Write a custom connector

Status: current guide. Last reviewed: 2026-11-17.

How to connect a service of your own to an Embassy server without writing code: define it in the developer portal, save it, connect your account as you connect any other, and try it from your own agent. The portal opens from **Add a connector → Custom connector**, on the web and in the iPhone, Android and Mac apps. Every server serves the same guide for anyone to read at `/developers/guide`, with each field of the rule template; what the server does with a connector is in [Custom connectors](custom-connectors.md).

## Before you start

- The server's admin has set **Custom connectors** to **On** (Server admin, Server). Then **Custom connectors** is in your account menu (`/app/developers`), and on Home once you have saved a connector (D222).
- You have a username on the server: your connectors are named after it.
- The service has an OpenAPI 3.0 or 3.1 document, at an https address or as a file you can paste.
- Its accounts sign in with OAuth 2 (authorization code), and you have an app at the provider with its client ID and secret; or with an API key or token its owner makes at the provider, and you have one to connect with.

## 1. Fill in the form

Open **Custom connectors** and press **New connector**. Custom connectors lists the connectors you defined; nobody else sees them, and only you can connect and use them.

- **Name:** after your username, `@olive/tasks`: lowercase letters, digits and hyphens, not one of the server's own services, and fixed once saved. **Title:** what people see.
- **Sign-in:** choose **OAuth 2** or **API key**. Either way, say who the account is: one call and expressions for its ID and its name (`tasks.get_user`, `response.id`, `response.email`).
  - **OAuth 2:** register the redirect address the form shows with the provider's app, then give the authorize and token addresses, the scopes, how the client signs in to the token address (HTTP Basic, or in the form's body) and the client ID and secret (sealed, never shown again). A query in the authorize address, such as Notion's `?owner=user`, is sent with every sign-in.
  - **API key:** what the key is called, how its owner makes one, where it is sent (a header or the query, its name and its value, such as `Authorization` and `'Bearer ' + key`).
- **APIs:** a short name each (`tasks`) and the document's https address, or the document pasted. Tools call `<api>.<operationId>`; only the operations the tools and the sign-in call are kept. Under **Headers and operations that only read**, give the headers every call to it sends (`Notion-Version: 2022-06-28`), and name the operations that are not a GET but only read, such as a search sent as a POST, so read tools may call them.
- **Rule template:** the connector's tools in YAML, which starts as a working example:

```yaml
tools:
  - name: list_tasks
    title: List tasks
    description: Lists the open tasks in one project, a page at a time.
    effect: read
    call: tasks.list_tasks
    input:
      project_id: { type: string, maxLength: 64, description: The project's id }
      cursor: { type: string, maxLength: 200, optional: true, description: The next page }
    with: { project_id: input.project_id, cursor: input.cursor }
    items: response.results
    page: { input: cursor, next: response.next_cursor }
    output:
      record: { id: { type: string, maxLength: 64 }, title: { type: string, maxLength: 500 } }
      map: { id: item.id, title: item.content }
    release: ['true'] # checked on every record before it leaves
```

Every tool makes one call. Expressions are CEL; inputs need a description, free strings a `maxLength` and arrays a `maxItems`; a read tool needs `items` and `release`, a write tool a `preview`. The guide at `/developers/guide` has every field, the shared record kinds, limits and the names each expression sees.

## 2. Check and save it

**Check** runs every check and stores nothing; each problem names its field and, in the rule template, its line, such as _Rule template, line 6: tasks.list_task is not an operation in tasks’s document_. **Save** runs the same checks (the name, each document fetched and pinned, the template against them) and keeps the connector as a new version. Then connect your account on its page, as you connect any other: **Connect your account** sends you to the provider to sign in with your client, or, for an API key, its box takes your key. That is where a wrong token address, client or key shows: the connect says why and connects nothing, and you fix the form and save again.

From a script, the form is `POST /v1/dev/form/check` and `POST /v1/dev/form/save` as a signed-in person. An API key connector can also be published as a whole connector file with `POST /v1/dev/connectors` (`{ file, documents: { <api>: { text } } }`), named after your username; its file is checked against `connectorSchema` (`$id` `https://embassys.ai/schemas/connector/1.json`, in `@embassys/connector-manifest`).

## 3. Connect your account and try it

On your connector's page, press **Connect your account** and sign in to the provider again; an API key connector is connected already, and its page takes another key to connect again. Then ask your agent to use the service: it finds the action with `find_actions`, reads its inputs with `get_action` and runs it with `run_action`, under your own permission, as any other tool.

To change it, press **Edit** on its page: leave the client secret empty to keep the saved one, and an API's address empty to keep its saved document. Saving again serves the new version at once.

Sharing a connector with others, through review, is not in this version (D221).

## Examples

- **Notion:** a public integration at notion.so/profile/integrations, its redirect address the form's. OAuth 2 with the authorize address `https://api.notion.com/v1/oauth/authorize?owner=user`, the token address `https://api.notion.com/v1/oauth/token`, no scopes and HTTP Basic; who the account is `notion.get_self` (`GET /v1/users/me`), `response.bot.owner.user.id` and `response.bot.workspace_name`. The API sends `Notion-Version: 2022-06-28`, and `search` (a POST) only reads.
- **Cloudflare, one domain:** an API key, sent as `Authorization` with `'Bearer ' + key`; who the account is `cloudflare.verify_token` (`GET /user/tokens/verify`), `response.result.id`. Make the token in Cloudflare under My Profile, API Tokens, with Zone Resources set to the one zone: the connector reaches no other.

## Related pages

- [Custom connectors](custom-connectors.md)
- [Connectors](connectors.md)
- [Decisions](decisions.md) (D208 to D213, D221)
