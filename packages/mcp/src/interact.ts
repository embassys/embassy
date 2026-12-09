/**
 * Asking the person at the keyboard, in clients that can ask. MCP elicitation
 * puts a question in the client's own interface, for the two moments that are
 * the user's to decide rather than the model's: which account an action uses,
 * when a permission covers several (a form with one choice), and opening
 * Embassy to approve or confirm their own request (a link the client offers to
 * open).
 *
 * Neither answer is trusted for anything. A chosen account is checked against
 * the permission exactly as an `account` argument is, and accepting a link
 * only means the person opened it: whether they decided is read back.
 *
 * From protocol 2026-07-28 a question is returned as an input-required result
 * and the client calls the same tool again carrying the answer, so a call must
 * reach the same question again on its retry and find the answer by its key.
 * Earlier protocols ask over the open session mid-call, which this stateless
 * server has none of (D58): those clients, and any that did not declare the
 * mode, are never asked and get the result's next step in words.
 */
import type { AccountChoice } from '@embassys/core';
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  PROTOCOL_VERSION_META_KEY,
  type InputRequiredResult,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { ACCOUNT_QUESTION, OPEN_QUESTION } from './protocol-ids.ts';

/** The first protocol whose `tools/call` asks through an input-required result. */
const INPUT_REQUIRED_VERSION = '2026-07-28';

/** The answer keys, stable across a retry (`protocol-ids.ts`). */
export const ACCOUNT = ACCOUNT_QUESTION;
export const OPEN = OPEN_QUESTION;

export type { AccountChoice };

/** The request's own envelope, which 2025-era requests do not carry. */
function envelope(ctx: ServerContext): Record<string, unknown> {
  return (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
}

/**
 * Whether this client can be asked in `mode`: on 2026-07-28 or later, having
 * declared it. A bare `elicitation: {}`, the only shape before modes existed,
 * means form.
 */
export function canAsk(ctx: ServerContext, mode: 'form' | 'url'): boolean {
  const version = envelope(ctx)[PROTOCOL_VERSION_META_KEY];
  if (typeof version !== 'string' || version < INPUT_REQUIRED_VERSION) return false;
  const capabilities = envelope(ctx)[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: { form?: object; url?: object } }
    | undefined;
  const elicitation = capabilities?.elicitation;
  if (!elicitation) return false;
  return mode === 'url' ? !!elicitation.url : !!elicitation.form || !elicitation.url;
}

/** Whether this call is the retry that carries an answer to `key`. */
export function answered(ctx: ServerContext, key: string): boolean {
  return inputResponse(ctx.mcpReq.inputResponses, key).kind === 'elicit';
}

/** Stable form value for a choice: account ID alone for plain accounts, pair when destinations exist. */
function choiceValue(choice: AccountChoice, withDestinations: boolean): string {
  return withDestinations
    ? JSON.stringify([choice.account_id, choice.destination_id ?? null])
    : choice.account_id;
}

function choiceTitle(choice: AccountChoice, singleAccount: boolean): string {
  if (!choice.destination && !choice.destination_id) return choice.account || choice.account_id;
  const name = choice.destination || choice.destination_id || '';
  const suffix = choice.primary ? ' (Default)' : '';
  return singleAccount
    ? `${name}${suffix}`
    : `${choice.account || choice.account_id} — ${name}${suffix}`;
}

/**
 * Which account (and optional sub-destination, such as a calendar) an action
 * uses, as a one-choice form. Preselects the primary destination as `default`
 * when all choices belong to a single account.
 */
export function accountQuestion(
  owner: string | null,
  accounts: AccountChoice[],
): InputRequiredResult {
  const withDestinations = accounts.some((a) => a.destination_id !== undefined);
  const uniqueAccounts = new Set(accounts.map((a) => a.account_id));
  const singleAccount = uniqueAccounts.size === 1;
  const noun = accounts.find((a) => a.destination_noun)?.destination_noun ?? 'account';
  const title = withDestinations ? noun.charAt(0).toUpperCase() + noun.slice(1) : 'Account';
  const message = withDestinations
    ? singleAccount
      ? `You have several ${noun}s on ${accounts[0]!.account || accounts[0]!.account_id}. Which ${noun} should this use?`
      : `You have several ${noun}s across your accounts. Which one should this use?`
    : `This permission covers several of ${owner === null ? 'your' : `${owner}’s`} accounts. Which one should this use?`;
  const primaryChoice =
    withDestinations && singleAccount
      ? (accounts.find((a) => a.primary) ?? accounts[0])
      : undefined;
  return inputRequired({
    inputRequests: {
      [ACCOUNT]: inputRequired.elicit({
        message,
        requestedSchema: {
          type: 'object',
          properties: {
            account: {
              type: 'string',
              title,
              ...(primaryChoice ? { default: choiceValue(primaryChoice, withDestinations) } : {}),
              oneOf: accounts.map((a) => ({
                const: choiceValue(a, withDestinations),
                title: choiceTitle(a, singleAccount),
              })),
            },
          },
          required: ['account'],
        },
      }),
    },
  });
}

/** The choice the person picked, if it is one of those offered. */
export function chosenAccount(ctx: ServerContext, accounts: AccountChoice[]): AccountChoice | null {
  const picked = acceptedContent(ctx.mcpReq.inputResponses, ACCOUNT)?.account;
  if (typeof picked !== 'string') return null;
  const withDestinations = accounts.some((a) => a.destination_id !== undefined);
  return accounts.find((a) => choiceValue(a, withDestinations) === picked) ?? null;
}

/** A link to open Embassy at, to approve or confirm something. */
export function openQuestion(message: string, url: string): InputRequiredResult {
  return inputRequired({ inputRequests: { [OPEN]: inputRequired.elicitUrl({ message, url }) } });
}

/** Whether the person said they opened the link. */
export function opened(ctx: ServerContext): boolean {
  const answer = inputResponse(ctx.mcpReq.inputResponses, OPEN);
  return answer.kind === 'elicit' && answer.action === 'accept';
}
