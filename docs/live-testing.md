# Live testing

Status: current guide. Last reviewed: 2026-12-06.

How to run the on-demand end-to-end run that walks the [test matrix](test-matrix.md). It runs on a maintainer's laptop, not in GitHub Actions, and uses separate test accounts only. Secrets never go in the repository: `.env.live.example` lists the names, and the values come from a password manager through a maintainer's own references file, `.env.live.1password`, which git ignores ([1Password](#1password)).

## Run it

```sh
# Needs no accounts: local Worker, protocol client and card host.
bash scripts/check.sh --live

# Everything configured, local and Cloudflare, secrets from the project's 1Password vault.
op run --env-file .env.live.1password -- bash scripts/check.sh --live=local,cloudflare

# Only the live run, all providers (unbuilt ones are reported as planned).
op run --env-file .env.live.1password -- pnpm live --target all

# Verify local provider mock servers against every configured real provider (no deploy).
op run --env-file .env.live.1password -- pnpm --filter @embassys/live verify-mocks

# Bring up any provider mock server locally on demand.
pnpm --filter @embassys/mock-google serve --port 9101

# A pull request, with the result posted to it (docs/testing.md); reads .env.live.1password,
# or the file EMBASSY_LIVE_ENV names.
bash scripts/pr-check.sh 12 --live=local,cloudflare

# While developing: a local server asked through Claude Code, no accounts beyond its sign-in.
LIVE_CLI_AGENTS=claude-code pnpm --filter @embassys/live live --target local
```

`--runs N` overrides `LIVE_RUNS`, and `--skip-agents` leaves out the paid model calls. Whatever is not configured is skipped and named in the report.

Before deploying anything, the runner refreshes each test account's Google token and stops if a token lacks a scope the server asks for, or if one of the Calendar, Gmail, Drive and Docs APIs is not turned on in the OAuth client's project, naming what to fix.

For each target the runner:

1. builds the Cloudflare Worker and deploys a throwaway server: a Worker named `embassy-live-<run>` with its own D1 database on the test account, or `wrangler dev` with a local D1 in a temporary folder;
2. sets the server up with a generated deploy secret (the only secret it deploys with), creating the owner as admin with a password, and saves the test OAuth client through the admin API (`POST /v1/admin/connectors/google`) when the Google test account is configured; then signs in, registers a client, consents and gets a token, the way assistants do;
3. checks the refusal before Google is connected, through the protocol client, the card host and the agents;
4. writes known events to the test calendar, stores the test account's tokens in the server (access token already expired, so the first call must refresh it), then checks `read_calendar`, the refresh, the card and the agent cases;
5. with the second test account set, adds a second person: the admin invites `member@example.com`, who joins, lets in their own assistant and gets the second account's Google tokens. Then the admin's assistant asks for the member's calendar and the member approves with the place left out, the member's assistant asks for the admin's and the admin declines, the admin's assistant adds an event to the member's calendar once they approve, and the member ends the first permission. Each decision goes through the app's `/v1` API, as the Home page sends it, so no person is needed;
6. verifies local provider mock parity (`mock-parity`, D274): runs each configured connector against both the real provider and a fresh local instance of `packages/mock-<id>`, failing the run if HTTP status classes, content types or JSON wire shapes drift (`microsoft-check` and `todoist-check` run the same check automatically);
7. checks the access log, then deletes the Worker, its database and the seeded events, even when a check failed.

The report is written to `test-results/live/<time>-<run>/`: `report.md` (matrix tables, agent cases with pass^k, failed runs), `transcripts.json` and card screenshots in `cards/`. With a Claude key set, each failed agent run gets a short note on its likely cause; the note is not scored. The run exits non-zero when any cell fails.

## Set up once

### Cloudflare test account

Use a separate Cloudflare account. Sign Wrangler in to it as a named profile, so your own account is never used:

```sh
cd adapters/cloudflare
pnpm exec wrangler auth create embassy-test
```

Set `LIVE_CLOUDFLARE_PROFILE=embassy-test`. Where there is no browser to sign in (a cloud session), leave the profile empty and set `CLOUDFLARE_API_TOKEN` (an API token for the test account from the "Edit Cloudflare Workers" template, with D1 edit added) and `CLOUDFLARE_ACCOUNT_ID` instead; Wrangler reads both from the environment. A run creates and deletes one Worker and one D1 database. The account needs the Workers Paid plan, as every Embassy Worker does ([Deploy on Cloudflare](deploy-cloudflare.md#the-workers-paid-plan), D73): on the free plan requests start failing with error 1102 once Cloudflare stops tolerating their CPU time.

### Google test account and OAuth client

1. Create two Google accounts used only for testing, one for each person the run puts on the server, and give each a calendar.
2. In a Google Cloud project owned by that account, enable the Google Calendar, Gmail, Drive and Docs APIs, configure the OAuth consent screen (External) with the scopes below, and publish it (In production). Leave the logo empty and don't submit it for verification: an unverified app works for up to 100 users after a one-time "Google hasn't verified this app" screen.
3. Create an OAuth client of type Web application with the redirect URI `http://localhost:8765/callback`. For the [App check](app-check.md), also add the test server's redirect URI (see [Connectors](connectors.md)).
4. Get a refresh token for each account, once (Google lets no automated browser or agent through its sign-in, so this is the only step a person does):

   ```sh
   LIVE_GOOGLE_CLIENT_ID=… LIVE_GOOGLE_CLIENT_SECRET=… pnpm --filter @embassys/live google-login
   ```

   Open the printed link, sign in as the test account and allow access, leaving every box ticked. The command prints the refresh token; it never writes it to disk. Run it again for the second account.

5. Save the client ID, the client secret and the refresh tokens in the vault (see [1Password](#1password)): the first account's as `LIVE_GOOGLE_REFRESH_TOKEN`, the second's as `LIVE_GOOGLE_REFRESH_TOKEN_2`.

The token covers sign-in (`openid`, `email`) and every scope the server asks Google for: `calendar.events.readonly` and `calendar.events.owned` (which also lets the runner write and remove its test events), `gmail.readonly` (which also lets a check read sign-in codes emailed to the test address) and `gmail.send`, `documents`, `drive.readonly` and `drive.file` (which also lets the runner delete the documents a check created). A token made before D197 holds the broader `calendar.readonly`, `calendar.events` and `drive` instead, which the runner counts as covering them; Google may list `drive` without `documents`. Each run saves this OAuth client as the throwaway server's own Google client, so the stored tokens refresh against the right client.

A published app's refresh token lasts until it goes unused for six months, the account's password changes (Google then revokes tokens with Gmail scopes), or someone removes the app's access. Disconnecting the account from any Embassy server that uses the test client removes the app's access too: Disconnect revokes the token at Google, and Google then revokes every token that account gave the client, the stored one included. So never press Disconnect on a test account; use a new server instead. Run `google-login` again when the runner says the token was refused. If the consent screen is left in Testing instead, tokens expire after 7 days and the account must be a test user.

### Microsoft test account and Entra app

The live run covers Microsoft when `LIVE_MICROSOFT_*` is set (`outlook-calendar`, `outlook-email`, `outlook-write`, [Test matrix](test-matrix.md)); `microsoft-check` runs the connector's own code against the account without a server (D181).

Outlook.com locks a new account that sends itself mail too often: its tokens are then refused with AADSTS70000 ("User account is found to be in service abuse mode") until its owner signs in at outlook.com and passes Microsoft's check. So the run sends as little as it can: `outlook-email` reuses the attachment message an earlier run sent while it is still in the Inbox, and `outlook-write` tries `send_email` only with `LIVE_MICROSOFT_SEND=1`.

1. Create a personal Microsoft account used only for testing (Outlook.com), and put a few events and messages in it.
2. In the Microsoft Entra admin center, register an app for any organizational directory and personal Microsoft accounts, with the Web redirect URI `http://localhost:8765/callback`, the delegated Graph permissions in [Connectors](connectors.md#self-hosters-microsoft-entra-app), and a client secret.
3. Save the Application (client) ID and the secret's Value in the vault as `LIVE_MICROSOFT_CLIENT_ID` and `LIVE_MICROSOFT_CLIENT_SECRET`, and get a refresh token for the account, once:

   ```sh
   op run --no-masking --env-file .env.live.1password -- pnpm --filter @embassys/live microsoft-login
   ```

   Open the printed link, sign in as the test account and accept. Save the printed token as `LIVE_MICROSOFT_REFRESH_TOKEN`.

4. Check the connector against the account; `--write` also adds an event a week ahead and sends a message to the account itself:

   ```sh
   op run --env-file .env.live.1password -- pnpm --filter @embassys/live microsoft-check --write
   ```

   It prints counts and field names, never what the mail or events say.

### Todoist test account and app

`todoist-check` runs the Todoist connector's own code against a test account without a server (D189); the live run does not cover Todoist yet.

Todoist sends a new refresh token on every refresh and revokes every token the account gave the app when an old one is used again after a minute, so each check must keep the newest. With `LIVE_TODOIST_KEYCHAIN`, a macOS Keychain service name, the scripts read the token from the Keychain and replace it there themselves, never printing it; without it, they read `LIVE_TODOIST_REFRESH_TOKEN` and print the new one, which must be saved before the next run.

1. Create a Todoist account used only for testing.
2. In Todoist's App Management Console, create a test app with the OAuth redirect URL `http://localhost:8765/v1/connections/todoist/callback`, and save its Client ID and secret as `LIVE_TODOIST_CLIENT_ID` and `LIVE_TODOIST_CLIENT_SECRET`.
3. Sign the account in once:

   ```sh
   op run --env-file .env.live.1password -- pnpm --filter @embassys/live todoist-login
   ```

   Open the printed link, sign in as the test account and agree.

4. Check the connector against the account; `--write` also adds a task called "Embassy live check" to the inbox, then changes it with `update_task` (title, priority, no due date), completes it, reopens it and completes it again; delete it afterwards:

   ```sh
   op run --env-file .env.live.1password -- pnpm --filter @embassys/live todoist-check --write
   ```

   It prints counts and field names, never what the tasks say. On an empty account the reads find nothing; run it again after `--write` to read the added task.

### Coding-agent CLIs

Claude Code and the Codex CLI are real MCP clients that run on the same machine as the runner, so they can test a local server. Install them and sign in once (`claude`, then `codex login`); a claude.ai or ChatGPT account is enough, no API key. Then list the ones to use:

- `LIVE_CLI_AGENTS=claude-code,codex-cli`
- `LIVE_CLAUDE_CODE_MODEL` and `LIVE_CODEX_MODEL` pick a model; without them each CLI uses its own default, and the report names the model Claude Code used.

Each case starts the CLI in an empty temporary folder with only the server's MCP server, the server's tools pre-approved and no other tools: Claude Code with `--print --strict-mcp-config --tools "" --setting-sources ""`, Codex with `exec --ignore-user-config --sandbox read-only`. The access token goes in a file readable only by you (Claude Code) or an environment variable (Codex), never on the command line. A run that cannot start, has no result, or hits a usage or rate limit is invalid, not failed.

### Model API keys (optional)

- Claude: `ANTHROPIC_API_KEY`; `LIVE_CLAUDE_MODEL` defaults to `claude-opus-5-5`.
- OpenAI: `OPENAI_API_KEY` and `LIVE_OPENAI_MODEL` (no default).

Use keys from test or low-limit projects. A full run asks each model 6 cases × `LIVE_RUNS` times. These test the server with the providers' hosted MCP clients; the apps' own harness is covered by the [App check](app-check.md).

### 1Password

The project's test secrets live in the 1Password vault "Embassys Test". A maintainer's `.env.live.1password`, kept in their checkout and ignored by git, lists them as `op://` references, never values, and `op run --env-file .env.live.1password -- …` resolves them for that one command. It has the names in `.env.live.example`, each set to `op://Embassys Test/<item>/<field>`; a maintainer shares it privately, never through the repository or an issue. `scripts/pr-check.sh --live` reads it from the checkout it runs in, or the file `EMBASSY_LIVE_ENV` names. To run the live checks on a new machine:

1. Install the 1Password CLI (`brew install 1password-cli` on macOS; on Linux, the zip from 1Password's download page) and check `op --version` prints 2.x.
2. Ask a maintainer for the token of the vault's read-only service account (stored in their own 1Password as "Service Account Auth Token: Embassy test (Claude)"). Never paste it in chat, an issue or the repository.
3. Make it available to every terminal, from the macOS Keychain rather than a plain-text file:

   ```sh
   security add-generic-password -a "$USER" -s op-embassy-test -w   # paste the token when asked
   echo 'export OP_SERVICE_ACCOUNT_TOKEN=$(security find-generic-password -a "$USER" -s op-embassy-test -w 2>/dev/null)' >> ~/.zshrc
   ```

   With it set, `op` in that terminal sees only the test vault; `unset OP_SERVICE_ACCOUNT_TOKEN` for your own vaults.

4. Put `.env.live.1password` at the root of your checkout (or anywhere, with `EMBASSY_LIVE_ENV` naming it for `pr-check.sh`). Check: `op run --env-file .env.live.1password -- true` exits without an error.

For a cloud session (Claude Code on the web), set `OP_SERVICE_ACCOUNT_TOKEN` as an environment variable of the cloud environment (not a network secret: `op` decrypts on the machine) and allow `*.1password.com` and `*.googleapis.com` in its network access (the runner refreshes the test tokens and writes test events itself). A fresh cloud container then needs three things before the run:

```sh
npm i -g pnpm@12.14.0    # the container's pnpm is older and reads the lockfile as broken
curl -sSfLo /tmp/op.zip https://cache.agilebits.com/dist/1P/op2/pkg/v2.30.3/op_linux_amd64_v2.30.3.zip \
  && unzip -oq /tmp/op.zip op -d ~/.local/bin    # op is not preinstalled
export CHROMIUM_PATH=$(ls -d /opt/pw-browsers/chromium-*/chrome-linux/chrome | head -1)
op run --env-file .env.live.1password -- pnpm live --target cloudflare --skip-agents
```

Claude may run this without asking (see `AGENTS.md`). A maintainer allows the `op run` commands in their own `.claude/settings.local.json`, ignored by git, so it does not stop for permission ([CONTRIBUTING.md](../CONTRIBUTING.md)).

Vault items and gotchas:

- "Google embassys (Test and Cloud)": the OAuth client (`client_id`, `client_secret`) and the first test account's `LIVE_GOOGLE_REFRESH_TOKEN`. References can't contain brackets, so they name this item by its ID, as `.env.live.1password` does. The second test account's refresh token is stored as `LIVE_GOOGLE_REFRESH_TOKEN_2`, for the two-person checks.
- "Cloudflare": `API token` (a user token; verify it at `/user/tokens/verify`) and `Account Id`.
- The service account is read-only: a new secret, such as a refresh token from `google-login`, is saved by a maintainer in the 1Password app.
- `op run` masks injected values in the output, which breaks the link `google-login` prints. Run it with `--no-masking`:

  ```sh
  LIVE_GOOGLE_CLIENT_ID="op://Embassys Test/<google-item-id>/client_id" \
  LIVE_GOOGLE_CLIENT_SECRET="op://Embassys Test/<google-item-id>/client_secret" \
  op run --no-masking -- pnpm --filter @embassys/live google-login
  ```

To use other accounts or keys, copy `.env.live.example` to `.env.live` (ignored by git), fill it with your own references and pass `--env-file .env.live` instead (and `EMBASSY_LIVE_ENV=.env.live` to `pr-check.sh`).

### Browser

The card host uses Chromium through Playwright. `scripts/check.sh` installs it unless `CHROMIUM_PATH` names a Chromium already installed.

## Known limits and open questions

- Connecting Google through the consent screen is not part of the live run; it is done in the real apps in the [App check](app-check.md).
- If a run is killed, its Worker and D1 database stay on the test account, named `embassy-live-<run>`; delete them with `wrangler delete --name …` and `wrangler d1 delete …`. Claude may delete these leftovers without asking; nothing else on the test accounts.
- Only Cloudflare can be deployed until the other adapters exist.

## Sources

- `apps/live/src/run.ts`, `apps/live/src/env.ts`, `apps/live/src/google.ts`, `apps/live/src/google-login.ts`, `apps/live/src/microsoft-login.ts`, `apps/live/src/microsoft-check.ts`, `apps/live/src/todoist-login.ts`, `apps/live/src/todoist-check.ts`, `apps/live/src/todoist-token.ts`, `apps/live/src/parity.ts`, `apps/live/src/verify-mocks.ts`
- `apps/live/src/targets/cloudflare.ts`, `apps/live/src/report.ts`, `.env.live.example`, `scripts/check.sh`, `scripts/pr-check.sh`
- `apps/live/src/agents/claude-code.ts`, `apps/live/src/agents/codex.ts`, `apps/live/src/agents/cli.ts`, `apps/live/tests/cli.test.ts`

## Related pages

- [End-to-end test matrix](test-matrix.md)
- [App check](app-check.md)
- [Testing](testing.md)
- [Deploy on Cloudflare](deploy-cloudflare.md)
