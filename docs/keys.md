# Keys that lock connected accounts

Status: partly built. Last reviewed: 2026-11-27.

How a person's connected accounts get locked so that neither a copy of the database nor the deploy secret, nor both, opens a provider token: each token is locked with a key of its own account, which only the person's devices and the agents they approved can open (D198, D200, D201, D202, D203, D204, D205, D206, D207, D223, D231). This page is the plan and records what is built so far; the rest of the design is not built. Device answers already work this way ([Sensitive answers from a device](sensitive-data.md)); this page is about the tokens of connected accounts and the permissions that use them.

## Behavior

### What it promises

| Someone holds                                                          | They can open                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------ |
| A copy of the database or a backup                                     | Nothing                                                |
| The database and the deploy secret (or the deployment's root key)      | Nothing                                                |
| Both, and an agent of their own that a person approved for one account | That one account, and nobody else's                    |
| The running server, during a call                                      | What that call uses (unchanged: it calls the provider) |

A person who never turns this on keeps today's protection: tokens sealed by the vault only, opened by the database and the deploy secret together ([Setup and admin](setup-and-admin.md#the-deploy-secret-and-the-servers-keys)).

### The keys

- **Root key**, one per person: written out as their secret, 32 characters (30 random, 150 bits, and 2 that check for typos, D199), made on their first device and shown to them once (with a QR code), kept again only behind their devices' locks. Its lock key's public half is what account keys are locked to, so only the root opens them (D200); it also vouches for their devices and is never used in a call.
- **Account key**, one per connected account: 32 random bytes, made by the server when the person locks their accounts or connects one, while it holds that account's tokens anyway (D200). It locks that account's tokens.
- **Device key**: a passkey on each of the person's devices (the phone app's secure hardware, or a browser passkey whose PRF output gives it a key pair). It signs the person's permissions and opens that device's copy of the root.
- **Agent key pair**, one per agent sign-in: made by the server when the agent signs in. The server keeps the public half; the private half travels only in the agent's own tokens (built, below).
- **The server's vault**, from the deploy secret or the deployment's root key: the outer lock on every row, as today. Alone it opens nothing.

### What is stored

Every row below is also sealed by the vault on the outside.

- **Row A**, per connected account: the provider's tokens locked with the account key.
- **Row K**, per connected account: the account key locked to the root's lock key.
- **Row D**, per device: the root locked to the device's key. Listing these lists the person's devices; deleting one removes a device.
- **Row B**, per agent key, for the person's own agents or under one approved permission: the account key locked to the agent's public key. The server makes the ones it can while it holds the tokens (locking, connecting); the person's device makes the rest. It opens that one account only.
- **The permission**, signed by the device that approved it, over what it allows, the agent's public key and the accounts it names.

A call goes: the agent's token carries its private key, which opens its Row B, which gives the account key, which opens Row A. A device goes: its passkey opens its Row D, the root opens each Row K.

### A new device

Either an existing device approves it (the person types the code the new device shows; the existing device locks the root to the new device's key, D206), or the person types or scans their secret, and the new device locks the root to itself and signs its own passkey with a key derived from the root. Someone who lost every device and the secret reconnects their accounts: a new root, new account keys, and their agents' Row B made again from the agents' public keys.

### Rollout and existing data

Nothing changes for anyone on upgrade. Locking is per person and opt-in: once a person has set up their secret, locking makes a key for each of their accounts and, in one write per account, locks its tokens with it, stores Row K and a Row B for each agent key of theirs and of the people their live permissions over it are for, replacing the vault-only tokens (built, below). Agents get their key pairs at their next sign-in or token refresh (below), so by then active agents have one; one that has none is refused until a device of the person's gives it the account. A backup taken before a person locks still holds their old row; reconnecting the account afterwards replaces the token itself.

### Built so far: agents' keys in their tokens

When an agent signs in, or refreshes a token that carries no key, the server makes an X25519 key pair (`AgentKeys`, `packages/core/src/agent-keys.ts`) and keeps only the public half, in `agent_keys` (person, OAuth client, public key; migration 0032, deleted with the person). The private half, sealed by the vault and bound to the person and the agent, goes into both tokens issued (`agentKeyTokens`, `packages/auth/src/agent-key.ts`):

- the access token's `agent_key` claim, read by the `/mcp` token check as `McpPrincipal.agentKey`;
- the refresh token, after Better Auth's 32 random letters. Better Auth stores refresh tokens as a hash of the whole token, so the database never holds the key.

A refresh carries the same key on (and notes when, `usedAt`); a new sign-in makes a new pair, so each sign-in has its own key. A refresh token from before has only the 32 letters and gets a new key at its next refresh. Nothing reads the key yet: the steps below use it.

### Built so far: the secret, the root and devices

The key code is one package, `@embassys/keys` (`packages/keys`), WebCrypto only, for the server, the web app and other clients, with test vectors in `packages/keys/tests/vectors.json`:

- **The secret** (`makeSecret`, `formatSecret`, `parseSecret`): 30 characters from Crockford's base32 and 2 check characters (the first 10 bits of SHA-256 of `embassy secret v1\n` and the 30), shown as eight groups of four. Reading one ignores case, spaces and dashes and takes O as 0 and I and L as 1; a wrong length, character or check is refused before anything is tried.
- **The root** (`rootOf`): HKDF-SHA-256 of the secret's characters (salt `embassy root v1`), from which come its lock key (X25519, below) and the vouch key (Ed25519, `vouch`, `vouched`).
- **A device's key** (`deviceKeyFromPrf`): an X25519 pair derived from the passkey's PRF output for `embassy device key v1`, so a browser stores nothing; an app may keep its pair in secure hardware instead. The root vouches for a device by signing `embassy device v1`, the person, the passkey's credential ID and the device's public key (`deviceStatement`).
- **Locking to a key** (`sealTo`, `openWith`): X25519 with a pair made for each value, HKDF-SHA-256 and AES-256-GCM, bound to its place (`contexts`: Row D by person and credential, Row K by person and account, Row B by permission, account and agent key).

On the server (`KeyChain`, `packages/core/src/key-chain.ts`, and `/v1/keys`, [Client API](client-api.md)):

- A person's first device sets their root: the client sends the root's vouch key's public half and the device, which must be one of the person's own passkeys, or a phone app's key (below), and carry the root's vouch. The server keeps the public half (`root_keys`) and the device (`device_keys`: its passkey, name, public key, the vouch, and its copy of the secret locked to its own key, sealed again by the vault). A root can be set again only while no device holds it.
- Another device joins with the root's vouch: anyone with the secret can vouch for a device, so no other device needs to be online.
- A device fetches its own copy of the secret and opens it with its key; the server cannot. A device is removed by its owner, or with its passkey.

### Built so far: locked accounts

The root also has a lock key (X25519, from HKDF of the root, `root.lock`), whose public half the first device sends with the vouch key's (`lock_public_key`), so the server can lock an account the moment it holds its tokens and only the root opens it again (D200). In `@embassys/keys`: `makeAccountKey`; `lockAccountKey` and `openAccountKey` (an account key locked to the root's lock key, Row K, or to an agent's key, Row B, with `sealTo`); `lockToken` and `openToken` (Row A, AES-256-GCM, written `a1.<iv>.<ciphertext>`, bound to the account and the kind of token by `contexts.token`).

On the server (`AccountLocks`, `packages/core/src/account-locks.ts`, used by `Connections`):

- `POST /v1/keys/lock` locks the person's accounts (`root_keys.locked_at`) and every account they have connected: a new account key, the tokens locked with it inside the vault's seal, Row K (`account_keys`) and a Row B for each agent key (`account_copies`): the person's own, and each of the people their live permissions over that account are for, all in one write per account. Accounts they connect later, or again, are locked the same way as they are connected. A device's account has no token and is not locked.
- An agent's call opens the account with the key its token carries: its Row B, then the account key, then the token. The key rides from the access token through every call that reads the account, including its kept reads, opened records and download links. A refresh locks the new tokens with the same key. A call without a copy for the account is refused with `account_locked` before any other call's refresh is shared with it.
- A device lists the locked accounts' Row K (`GET /v1/keys/accounts`) and the person's agents' public keys (`GET /v1/keys/agents`), opens Row K with the root and gives one of their own agents the accounts (`POST /v1/keys/agents/{id}/copies`).
- Someone with the database and the deploy secret, and no agent's token, opens none of a locked account's tokens (`apps/server/tests/locked-accounts.test.ts`).

### Approved writes on locked accounts

The agent supplies its key on writes as it does on reads (D291). A review on a phone or in a browser carries no agent key. It records the approval and the chosen account and calendar with the sealed write. The original call finishes the write if it is still waiting. Otherwise the same agent calls the tool again with the same inputs and `request_id` before the deadline. It can do this on another server instance. The server never saves the agent's key with the write.

Before claiming the write, the server checks the holder, the assistant, the live permission and the key for the selected account. Only one call can claim it. Revoking the permission or reaching the deadline first ends it unsent. See [protected write tests](../apps/e2e/tests/protected-writes.test.ts).

### Built so far: the web app as a device, and unlocking at sign-in

The web app is a device (D201; `apps/web/app/keys.ts`, `apps/web/app/pages/secret-key.tsx`):

- **Advanced protection**, under Privacy on the account page (the product's name for locking accounts), makes a secret key and shows it once in groups of four with its QR code and **Copy secret key**. Once the person ticks that they saved it, **Turn on with passkey** uses one of their passkeys on this browser (adding one first if they have none) and its PRF output as the device key, sends the root's public keys and the device (`POST /v1/keys/root`), and locks the accounts (`POST /v1/keys/lock`). Every new passkey asks for PRF (`passkey({registration: {extensions: {prf: {}}}})`). A browser whose passkey gives no PRF output is told to use another.
- Once locked, the dialog lists the devices and adds this browser from the secret key typed in: a typo is caught before anything is tried, and a secret that is not this person's is refused, by comparing the root's vouch key with the one the server keeps. The browser adds a passkey of its own (or uses the one already on it) and joins with the root's vouch (`POST /v1/keys/devices`).
- **An agent's sign-in.** A person whose accounts are locked sees the consent page on every sign-in (`askAgain`, D125 otherwise), and `/app/api/consent` answers `locked: true`. The page says the accounts have advanced protection, and **Connect with passkey** opens the root on this browser (its device's Row D), then each Row K (`GET /v1/keys/accounts`), and sends the account keys with the decision (`account_keys` on `POST /api/auth/oauth2/consent`). The server checks each is one of the person's locked accounts before Better Auth issues the code, then keeps them until the agent exchanges that code, locked with a key from it (`lockWithCode`: HKDF-SHA-256 of the code, AES-256-GCM, bound to the person and the agent) and found by the code's SHA-256 (`account_handoffs`, ten minutes, migration 0035). At the exchange the agent gets its key, the hand-off is taken, and each account key is locked to the agent's key (Row B), so its first call reads the account. If this browser cannot unlock (no device here, or the prompt was cancelled), the page offers **Connect without them**, and a device gives the agent its accounts later.

### Built so far: approving someone else with a passkey

When a person with advanced protection approves someone else's request (D202; `AccountLocks.approve`, `apps/web/app/keys.ts` `deviceApproval`):

- `GET /v1/requests/{id}/keys` gives the owner's device what it needs: the locked accounts of the request's kind (Row K, with the client API's account IDs), the holder's agent keys, the holder's root lock key if they have one, and the owner, holder and capability the signature names.
- **Approve with passkey** opens the root and, for each locked account approved, locks its key to each of the holder's agent keys (Row B, `contexts.agent(permission, …)`) and to the holder's root (Row H, `contexts.held`), and signs `approvalStatement` with the root's vouch key. The approval carries them as `device_approval`; the server checks the signature with the owner's root and that each account is covered and locked and each agent key the holder's, then keeps the signature (`approval_signatures`), Row B and Row H (`held_account_keys`) in one write before approving. A refused one approves nothing.
- The holder's agent reads the account at once. When the holder signs an agent in again, their device lists Row H under live permissions (`GET /v1/keys/held`), opens it with their root and hands it on at consent with the permission's ID (`account_keys[].permission_id`), and the server locks it to the new agent's key under that permission.

### Built so far: keys go when what they were given for ends

D203; `KeyStore.forget`, `AgentKeyStore.remove` and the scheduled job's sweep:

- Revoking a permission, by either person, ending it quietly or replacing it with a longer one, deletes its Row B and Row H at once. The job's sweep deletes those of every permission no longer in force, however it ended (ran out, a once already used, declined or revoked another way). The signed approval stays as the record of what the device approved.
- Disconnecting an agent deletes its keys and every copy locked to them: its tokens never work again, even if it is allowed again, and a new sign-in makes a new key.
- An agent's key unused for 31 days goes with its copies: refresh tokens for agents last 30 days, so no token can carry it.

### Built so far: agents on other servers

D204; `AgentKeys.child` and `AgentKeys.adopt`, `apps/server/src/cross-server.ts` and `apps/server/src/routes/federation.ts`:

- An agent asking someone on another server: its server derives a child key from the key the agent's token carries, for that server only (HKDF-SHA-256 with the server's name), and sends it with each call (`agent_key`).
- The owner's server keeps only its public half, as a key of the asker's assistant there. **Approve with passkey** locks the account to it like any agent key, and the agent's later calls, which bring the same child key, open the account.
- The asked server cannot open anything on the asker's server or on a third one with it.
- Servers pin each other's keys after first contact, and the asked server signs its answers (D205, [Central protocol](central-protocol.md#pinned-keys)), so central cannot swap a server's key and receive the child key or answer in its place. A holder on another server has no root on the owner's server, so their later agents need the owner to approve again.

### Built so far: a device approves a new one

D206; `KeyChain.askToJoin`, `joinCode` in `@embassys/keys`, `apps/web/app/keys.ts` (`askToJoin`, `approveJoin`):

- A browser that is not a device yet can, in Advanced protection, **approve it from another device** instead of typing the secret key. It adds a passkey of its own and sends its credential ID, a name and its encryption public key (`POST /v1/keys/join`); the person has one such ask at a time, for ten minutes.
- It shows six digits worked out from the person, the passkey and the key (`joinCode`). The person's other browsers show the ask on Home with **Approve** and **Decline**. Approving takes the code typed from the new device's screen, refuses one that is not the ask's, opens the secret with the passkey there, locks it to the new device's key (Row D) and vouches for it with the root, as joining with the secret does.
- The new browser sees that its passkey is a device and closes the dialog; the ask ends.
- The person's phones are told of the ask by push (`device_join`, D230), all but the phone asking, and the notice clears once the ask is approved, declined, replaced or ends ([Push notifications](push-notifications.md)).

### Built so far: a new secret key

D207; `AccountLocks.replaceRoot`, `rotationStatement` in `@embassys/keys`, `replaceSecret` in `apps/web/app/keys.ts`:

- In Advanced protection, **Get a new one** makes a new secret, shown once as at setup, and **Replace with passkey** opens the old root with this device's passkey. The old root signs the new root's public keys; every device gets the new secret locked to its key and the new root's vouch; every locked account's key and every account key others gave the person under a live permission is locked again to the new root (`POST /v1/keys/root/replace`).
- The server checks the old root's signature, each vouch, and that nothing is missing or extra, then replaces the root, Row D, Row K and Row H in one write. Account keys stay, so agents keep their copies and the tokens are not touched. The old secret then opens nothing the server keeps.
- **Remove** beside each device deletes it with its copy of the secret, for a lost one.

### Built so far: a phone app's key as a device

D223; `KeyChain`, `DeviceKind` in `@embassys/storage`:

- A device is a browser's passkey (`kind: "passkey"`) or a key a phone app made and keeps in the phone's secure storage, opened with Face ID or a fingerprint (`kind: "app"`). An app's device has no passkey: its credential ID is the ID the app gave its key, once per person.
- Everything else is as for a browser: the root vouches for it, so the app adds it with the secret key typed in or asks a device the person has, which approves it with the code it shows (D206); its copy of the secret is locked to its key. It is removed with **Remove** on another device.
- A browser approving a phone's ask sends its `kind` on, and opens the secret only with a device that is a passkey.

### Built so far: an agent's sign-in approved on a phone

D231; `signInCode` in `@embassys/keys`, `askPhone` in `apps/web/app/keys.ts`, `apps/web/start/routes/consent.tsx`:

- When the person's accounts are locked and a phone app is among their devices, the consent page asks the phones at once: it makes a one-time X25519 key and sends its public half (`POST /v1/keys/sign-in`). The server keeps one ask per person for five minutes, replacing the last, and pushes `agent_sign_in` to their phones ([Push notifications](push-notifications.md)).
- The page shows two digits worked out from the person and the one-time key. On a phone it also shows **Open Embassys app**, which opens the deployment's app there (`<app scheme>://sign-in?server=…`). **Use a passkey instead**, when they have a passkey device, ends the ask, and **Approve on your phone** asks again.
- The phone reads the ask (`GET /v1/keys/sign-in`), takes the approval only when the person types the same two digits, opens the secret with its own key, then each Row K and Row H with the root, and locks the list, `[{connection_id, permission_id?, account_key}]`, to the one-time key (`contexts.signIn`, `POST /v1/keys/sign-in/answer`, once).
- The page checks every two seconds, opens the answer and sends the keys with the decision, as with a passkey; the ask is deleted then.

### Steps still to build

1. The phone apps as devices (their side), opening the ask from its push.
2. Approving requests and agent sign-ins on the phone apps (their side), and on servers that do not have the web app's device yet.

## Known limits and open questions

- The running server sees the keys and the tokens during the calls that use them; this protects what is stored, not a server that is taken over while running.
- A new secret key (D207) does not reach a copy of the database taken before it: with the deploy secret and the old secret, that copy's tokens open. Reconnecting an account replaces its tokens.
- An agent that signs in again gets a new key. A holder with advanced protection passes the account on with their own passkey (D202); one without it needs the owner to approve again.
- Until the steps above land, a locked account answers `account_locked` wherever no agent's key is in the call: the owner's preview on an approval page, reads held for the owner to check, share links, the admin's setup check, other servers' calls, and permissions approved after locking without a device (the phone apps for now). Removing a locked account does not revoke it at the provider (its tokens do not open), so the owner revokes it there.
- Product questions from the design still open: approving on a browser without passkey PRF (confirm on the phone instead?), whether people without a passkey may share with others, and whether saving the secret is required at sign-up. One's own agents take one Face ID at each sign-in (D201). An agent that signs in on a browser that is not a device gets no accounts unless one of their phones approves it (D231) or a device gives them later.

## Sources

- `packages/keys/src/`, `packages/keys/tests/keys.test.ts`, `packages/keys/tests/vectors.json`
- `packages/core/src/key-chain.ts`, `apps/server/src/routes/keys.ts`, `apps/server/tests/keys.test.ts`, migration `0033_device_keys`
- `packages/core/src/account-locks.ts`, `packages/core/src/connections.ts`, `apps/server/tests/locked-accounts.test.ts`, `packages/storage/contract/keys.ts`, migration `0034_account_keys`
- `apps/web/app/keys.ts`, `apps/web/app/pages/secret-key.tsx`, `apps/web/start/routes/consent.tsx`, `apps/server/src/routes/auth.ts` (the consent decision's `account_keys`), `apps/server/tests/locked-accounts-browser.test.ts`, migration `0035_account_handoffs`
- `apps/web/app/pages/secret-key.tsx` (`ApproveJoinDialog`), `apps/web/app/pages/Home.tsx` (`NewDeviceNotice`), migration `0038_device_joins`
- `apps/server/src/routes/keys.ts` (`/v1/keys/sign-in`), `apps/web/app/keys.ts` (`askPhone`), migration `0040_sign_in_asks`
- Migration `0039_app_devices` (an app's device, D223), `packages/storage/contract/keys.ts`
- `apps/web/app/pages/request/sheet.ts` (`device_approval`), `apps/server/src/routes/requests.ts` (`/v1/requests/{id}/keys`), migration `0036_approval_signatures`
- `packages/core/src/agent-keys.ts`, `packages/core/tests/agent-keys.test.ts`
- `packages/auth/src/agent-key.ts`, `packages/auth/src/mcp-token.ts`
- `apps/server/src/services.ts`, `apps/server/tests/agent-keys.test.ts`
- `packages/storage/src/assistants.ts` (`AgentKeyStore`), `packages/storage/contract/assistants.ts`, migration `0032_agent_keys` on both backends

## Related pages

- [Sensitive answers from a device](sensitive-data.md)
- [Auth and MCP](auth-and-mcp.md)
- [Permissions](permissions.md)
- [Storage](storage.md)
- [Decisions](decisions.md)
