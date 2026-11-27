// Compile-time checks that the app's types (`types.ts`) read what the client
// API's contract says the server sends (`@embassys/contracts`, generated from
// contracts/openapi.json): `tsc` fails here when the contract changes under
// a field the app reads. Nothing here runs.
import type * as C from "@embassys/contracts";
import type * as A from "./types";

/** True when the server's answer `Sent` can be read as the app's `Read`. */
type Reads<Sent, Read> = [Sent] extends [Read] ? true : false;
/**
 * As `Reads`, except the `Narrowed` fields, which the contract leaves as any
 * string or object and the app spells out (the words it knows, such as a
 * connection's `status`, and the fields it reads); they must still be in the
 * contract.
 */
type ReadsExcept<Sent, Read, Narrowed extends keyof Sent & keyof Read> = Reads<
  Omit<Sent, Narrowed>,
  Omit<Read, Narrowed>
>;
type Holds<T extends true> = T;

export type ContractChecks = [
  Holds<Reads<C.UserBrief, A.UserBrief>>,
  Holds<Reads<C.MeOut, A.Me>>,
  Holds<Reads<C.TemplateOut, A.Template>>,
  Holds<ReadsExcept<C.ConnectionOut, A.Connection, "status">>,
  Holds<ReadsExcept<C.RequestOut, A.PermissionRequest, "status">>,
  Holds<Reads<C.RequestExtends, A.RequestExtends>>,
  Holds<Reads<C.SearchWords, A.SearchWords>>,
  Holds<Reads<C.SearchRow, A.SearchRow>>,
  Holds<Reads<C.SearchValue, A.SearchValue>>,
  Holds<Reads<C.SearchDates, A.SearchDates>>,
  Holds<Reads<C.CoveredAccount, A.CoveredAccount>>,
  Holds<ReadsExcept<C.GrantOut, A.Grant, "execution" | "paused_reason">>,
  Holds<Reads<C.AssistantOnPermission, A.AssistantOnPermission>>,
  Holds<Reads<C.LimitOut, A.AssistantLimit>>,
  Holds<ReadsExcept<C.ShareLinkOut, A.ShareLink, "status">>,
  Holds<Reads<C.CredentialOut, A.Credential>>,
  Holds<ReadsExcept<C.AccessLogOut, A.AccessEntry, "subject_kind">>,
];
