/**
 * Failures a connector reports. The reason is safe to show an assistant; the
 * provider's own message stays in `detail` for logs only.
 *
 * The reasons are a small generic set every connector shares. A refusal of a
 * connector's own is `refused` with a code: namespaced by the connector
 * (`notion.workspace_not_shared`), or one the Embassys apps already know
 * (`declaredRefusal('calendar_declined')`). That code is what the assistant
 * and the apps see as the reason.
 */
export type ConnectorErrorReason =
  /** The input was outside what the capability accepts. */
  | 'invalid_input'
  /** The provider rejected the token; the owner must reconnect. */
  | 'reconnect_required'
  /** The account's consent lacks a scope the capability needs. */
  | 'insufficient_scope'
  /**
   * The provider refused the server's own setup, such as an API not turned on
   * in its project: the server's admin fixes it, not the owner (a code the apps know).
   */
  | 'provider_configuration_error'
  /** The provider is limiting requests; `retryAfter` says for how long. */
  | 'rate_limited'
  /** The provider failed, timed out or could not be reached; trying again later may work. */
  | 'temporarily_unavailable'
  /** The provider's answer is larger than a call takes. */
  | 'response_too_large'
  /** The provider answered with something the connector does not understand. */
  | 'invalid_response'
  | 'upstream_error';

/**
 * A refusal a connector declares for the owner's approval choices
 * (`BindingOption.invalid`, `Approval.oneAccount`), with the code the apps
 * know it by, such as `calendar_invalid`. The core refuses with that
 * code as it is and never names it. Made with `declaredRefusal`.
 */
export type DeclaredRefusal = string & { readonly __declaredRefusal: true };

/** A refusal code a connector declares (`DeclaredRefusal`): lower case, digits and `_`. */
export function declaredRefusal(code: string): DeclaredRefusal {
  if (!/^[a-z][a-z0-9_]*$/.test(code)) throw new Error(`not a refusal code: ${code}`);
  return code as DeclaredRefusal;
}

/**
 * A connector's own refusal code: namespaced by the connector, as
 * `notion.workspace_not_shared` (lower case, digits and `_`, one dot), or a
 * `DeclaredRefusal` the apps already know.
 */
export type ConnectorCode = `${string}.${string}` | DeclaredRefusal;

const NAMESPACED = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** What a `ConnectorError` reports: a generic reason, or the code of a connector's own refusal. */
export type ConnectorFailure = ConnectorErrorReason | ConnectorCode;

export class ConnectorError extends Error {
  /**
   * What the assistant and the apps are told: one of the generic reasons, or,
   * for a connector's own refusal (`refused`), its code.
   */
  readonly reason: ConnectorFailure;
  /** Whether this is a connector's own refusal, whose `reason` is its code. */
  readonly refused: boolean;
  readonly detail: string | undefined;
  /** Seconds to wait before trying again, for `rate_limited`. */
  readonly retryAfter: number | undefined;

  constructor(reason: 'refused', options: { code: ConnectorCode; message?: string });
  constructor(
    reason: ConnectorErrorReason,
    detail?: string,
    options?: { retryAfter?: number | undefined },
  );
  constructor(
    reason: ConnectorErrorReason | 'refused',
    detailOrRefusal?: string | { code: ConnectorCode; message?: string },
    options: { retryAfter?: number | undefined } = {},
  ) {
    const refusal = reason === 'refused' && typeof detailOrRefusal === 'object';
    const code = refusal ? detailOrRefusal.code : null;
    if (
      reason === 'refused' &&
      (!code || !(NAMESPACED.test(code) || /^[a-z][a-z0-9_]*$/.test(code)))
    )
      throw new Error(`not a connector refusal code: ${String(code)}`);
    const shown: ConnectorFailure = code ?? (reason as ConnectorErrorReason);
    super(shown);
    this.name = 'ConnectorError';
    this.reason = shown;
    this.refused = refusal;
    this.detail = refusal
      ? detailOrRefusal.message
      : typeof detailOrRefusal === 'string'
        ? detailOrRefusal
        : undefined;
    this.retryAfter = options.retryAfter;
  }
}
