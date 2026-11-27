// A request on its own page: the sheet to decide one still waiting
// (`request/`), or, once it is not, the same layout read-only.
import { api, APIError } from "../api";
import { useInbox } from "../App";
import { day, firstName, possessive } from "../format";
import { askText } from "../plain";
import { Link, navigate, paths } from "../router";
import { useLoad, useReady } from "../session";
import { type PermissionRequest, type Template } from "../types";
import { Loading, Notice } from "../ui/bits";
import { Icon } from "../ui/icons";
import { AskedForCard, askedFor } from "./SentRequest";
import { PermSection, TermRow, Terms } from "./PermLayout";
import { RequestHead } from "./request/Head";
import { brandOfClient, brandOfMaker } from "../ui/agentMark";
import { RequestSheet } from "./request/RequestSheet";
import { useRequestBlocking } from "./blocking";

export function RequestPage({ id }: { id: string }) {
  const inbox = useInbox();
  const listed = inbox.requests.find((r) => r.id === id);
  // Beyond the loaded pages of Needs you, the request is read on its own before saying it no longer waits.
  const lookup = !listed && (inbox.loaded || inbox.failed);
  const { me } = useReady();
  const direct = useLoad(
    async (): Promise<PermissionRequest | null | undefined> => {
      if (!lookup) return undefined;
      try {
        const r = await api<PermissionRequest>("/v1/requests/" + encodeURIComponent(id), "GET", undefined, { expected: [403, 404, 410, 422] });
        // Only this owner's: one still waiting for the decision, or one that
        // was declined, withdrawn or left to expire, shown without its decision.
        return r.owner.id === me.id ? r : null;
      } catch (e) {
        // Approved since: the request is now a permission, under the same id.
        const grant = e instanceof APIError && e.status === 410 && e.reason === "request_approved" ? e.server?.grant_id : undefined;
        if (typeof grant === "string") {
          const used = e instanceof APIError && (e.server?.role === "requester" || e.server?.self === true);
          navigate(paths.permission(used ? "in" : "out", grant), { replace: true });
          return undefined;
        }
        if (e instanceof APIError && [403, 404, 410, 422].includes(e.status)) return null;
        throw e;
      }
    },
    [id, lookup],
  );
  const request = listed ?? (lookup ? direct.data : undefined) ?? undefined;
  const back = (
    <Link className="back-lnk" to={paths.home()}>
      <Icon name="back" />
      Home
    </Link>
  );
  if (!request)
    return (
      <div className="narrow wide detail">
        {back}
        {lookup && (direct.data === null || direct.error) ? (
          direct.error ? <Notice tone="error">{direct.error}</Notice> : <Notice>This request is no longer waiting for you.</Notice>
        ) : (
          <Loading />
        )}
      </div>
    );
  const waiting = request.status === "pending" && new Date(request.expires_at).getTime() > Date.now();
  return (
    <div className="narrow wide detail">
      {back}
      {waiting ? <RequestSheet request={request} /> : <RequestEnded request={request} />}
    </div>
  );
}

/**
 * A request you no longer decide: declined, withdrawn or left to expire. The
 * same layout, read-only: who asked and what, how it ended, why they asked
 * and what they asked for, with no tabs and no action but Report and Block,
 * as on a request still waiting.
 */
function RequestEnded({ request: r }: { request: PermissionRequest }) {
  const { setup, me } = useReady();
  const template = useLoad(() => api<Template>("/v1/templates/" + encodeURIComponent(r.template_ref)), [r.template_ref]);
  const person = r.requester.display_name;
  const first = firstName(person);
  // Your own agent's request (D177) has nobody to report.
  const blocking = useRequestBlocking(r.requester.id === me.id ? null : { name: person, handle: r.requester.handle, requestId: r.id }, first);
  const ended =
    r.status === "denied"
      ? "Refused" + (r.decided_at ? " " + day(r.decided_at) : "")
      : r.status === "withdrawn"
        ? "Withdrawn" + (r.decided_at ? " " + day(r.decided_at) : "")
        : "Expired " + day(r.expires_at);
  return (
    <article className="rq rq-ended" data-request-ended={r.id} data-status={r.status === "pending" ? "expired" : r.status}>
      <RequestHead
        title={`${first} asked to ${askText(r.template_ref, r.params, r.template_name, r.search)}`}
        person={{ id: r.requester.id, name: person, handle: r.requester.handle, to: paths.person("out", r.requester.id), label: `${person}, @${r.requester.handle}` }}
        status={{ text: `${ended}. This request is no longer waiting for you.` }}
        why={r.purpose ? { text: r.purpose, who: `What ${possessive(first)} agent said` } : null}
        say={{ id: r.agent_client_id || r.agent_name || r.requester.id, brand: brandOfMaker(r.agent_maker) ?? brandOfClient(r.agent_client_id) }}
        more={blocking.menu}
      />
      {!template.data ? (
        template.error ? <Notice tone="error">{template.error}</Notice> : <Loading />
      ) : (
        <>
          <PermSection id={`sees-${r.id}`} title={`What ${first} asked for`}>
            <AskedForCard r={r} template={template.data} setup={setup} owner={null} decider="you" />
          </PermSection>
          <Terms>
            <TermRow label="Access" value={askedFor(r, first)} />
          </Terms>
        </>
      )}
      {blocking.foot}
      {blocking.dialogs}
    </article>
  );
}
