// A request on its own page, laid out as a permission (D220): the kind's
// title with its ticket; what their agent said, in a bubble beside its arch;
// one card with who asks, what they would get and the rows the owner sets;
// who else sees it; and Refuse or Approve beside the deadline. Someone
// else's request has Report in a ••• menu beside the title and Block at the
// foot, as their page does (D144).
import { brandOfClient, brandOfMaker } from "../../ui/agentMark";
import { capital, day, kindIcon } from "../../format";
import { askText } from "../../plain";
import { Link, paths } from "../../router";
import { brand } from "../../brand";
import { type PermissionRequest } from "../../types";
import { Loading } from "../../ui/bits";
import { Icon } from "../../ui/icons";
import { Decision } from "./Decision";
import { requestThing } from "../assistants";
import { AskedBy, RequestHead } from "./Head";
import { useAsker, useSheet } from "./sheet";
import { WhatTheyGet } from "./WhatTheyGet";
import { FIELD_WORDS, windowWords } from "../searchWindow";
import { CompanyLine, makerLabel } from "./who-sees";
import { useRequestBlocking } from "../blocking";

export function RequestSheet({ request }: { request: PermissionRequest }) {
  const s = useSheet(request);
  const { r, person, first, own, their, was, template, approve, mutation, kind } = s;
  const asker = useAsker(r.id);
  const who = own ? null : { id: r.requester.id, name: person, handle: r.requester.handle, to: paths.person("out", r.requester.id), label: `${person}, @${r.requester.handle}`, checked: asker };
  const blocking = useRequestBlocking(own ? null : { name: person, handle: r.requester.handle, requestId: r.id }, first);
  return (
    <article className="rq" data-request={r.id} aria-label={`Request from ${person}: ${r.template_name}`}>
      <RequestHead
        // A short title of what it is about (D220): the kind for a read, what would be done for a write.
        title={mutation ? capital(askText(r.template_ref, r.params, r.template_name, r.search)) : `Your ${requestThing(r)}`}
        icon={mutation && kind === "email" ? "send" : kindIcon(r.connector_slug)}
        person={null}
        agent={own && r.agent_name ? { id: r.agent_client_id || r.agent_name, name: r.agent_name, maker: capital(makerLabel(r.agent_maker)), brand: brandOfMaker(r.agent_maker) ?? brandOfClient(r.agent_client_id) } : null}
        status={
          was
            ? {
                text: was.valid_until ? `Asks for longer: access now ends ${day(was.valid_until)}` : "Asks for longer",
                data: { "data-extends": was.grant_id },
              }
            : undefined
        }
        why={r.purpose ? { text: r.purpose, who: `What ${their} said` } : null}
        say={own ? undefined : { id: r.agent_client_id || r.agent_name || r.requester.id, brand: brandOfMaker(r.agent_maker) ?? brandOfClient(r.agent_client_id) }}
        more={blocking.menu}
      />

      {!template ? (
        <Loading />
      ) : (
        <form onSubmit={approve} aria-label="Approve this request">
          <WhatTheyGet s={s} askedBy={who ? <AskedBy person={who} /> : null} />
          {/* It names dates outside a connector's time limit, which approving lets it search (D249). */}
          {!!r.outside_search_window?.length && (
            <p className="rq-own-note" data-outside-window>
              <Icon name="info" />
              {own ? "Your agent asks" : `${capital(first)} asks`} for {FIELD_WORDS[r.outside_search_window[0]!.field].toLowerCase()} outside the time you keep{" "}
              {r.outside_search_window.map((w) => `${w.label} (${windowWords(w).replace(/^./, (c) => c.toLowerCase())})`).join(" and ")} to. Approving lets{" "}
              {own ? "it" : first} search the dates it asked for there.
            </p>
          )}
          {/* Outside the time limit, your own agent waits for you whether or not you asked it to. */}
          {own && r.outside_search_window?.length ? null : own && r.each_time ? (
            // Asked first because of the tool's setting (D267): nothing is read until you allow it.
            <p className="rq-own-note" data-own-note data-each-time>
              <Icon name="info" />
              {r.asked_because?.note ? (
                <span data-request-auto>
                  Asked because <b>{r.asked_because.tool}</b> is set to Auto{r.asked_because.account ? ` on ${r.asked_because.account}` : ""} and {brand().name} wasn’t sure: {r.asked_because.note}.{" "}
                </span>
              ) : r.asked_because ? (
                <span>
                  Asked because <b>{r.asked_because.tool}</b> is set to Ask each time{r.asked_because.account ? ` on ${r.asked_because.account}` : ""}.{" "}
                </span>
              ) : null}
              Nothing is read until you allow it, and allowing covers this read only. <Link to={paths.agents()}>Change</Link>
            </p>
          ) : own ? (
            <p className="rq-own-note" data-own-note>
              <Icon name="info" />
              You asked your agents to check with you first. {capital(first)} asks once. After you allow it, {first} uses this like you would.
            </p>
          ) : (
            <CompanyLine r={r} first={first} />
          )}
          {r.agent_client_id && (
            <details className="req-details">
              <summary>Request details</summary>
              <code>{r.agent_client_id}</code>
            </details>
          )}
          <Decision s={s} />
        </form>
      )}
      {blocking.foot}
      {blocking.dialogs}
    </article>
  );
}
