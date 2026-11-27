// A request's header: the sentence of what the person wants, the person with
// the address the server checked, and their agent's own words. A permission's
// page (D188) gives a kind's title with its tile instead of the sentence, and
// shows the words in two lines with More. A waiting request (D220) is laid
// out as a permission: the kind's title with its ticket, the agent's words in
// a bubble beside its arch, and who asks as the card's first row (AskedBy).
// Every page's agent words are that bubble. Someone else's request or result
// to check has a ••• menu beside the title, with Report (D144).
import { AgentFace, type AgentBrand } from "../../ui/agentMark";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "../../router";
import { Avatar, colorFor } from "../../ui/bits";
import { Icon } from "../../ui/icons";
import type { HeaderPerson } from "../PermLayout";

export function RequestHead({ title, icon, person, agent, status, why, clamp, say, more }: {
  title: ReactNode;
  /** The kind's icon, drawn as a tile beside the title (D188). */
  icon?: string;
  /** Null for your own agent's request, which has the agent's row instead. */
  person: HeaderPerson | null;
  /** Your own agent asking (D150, D177): its name and who makes it. */
  agent?: { id: string; name: string; maker: string; brand?: AgentBrand | null } | null;
  /** A quiet line under the person, such as how an ended request ended. */
  status?: { text: ReactNode; data?: Record<string, string> };
  why?: { text: string; who: string } | null;
  /** The agent's words in two lines, with More when they run longer (D188). */
  clamp?: boolean;
  /** The agent beside the words' bubble (D220): its id for its colour, and its maker when known. */
  say?: { id: string; brand?: AgentBrand | null };
  /** A ••• menu at the title's end, as a person's page has beside the name. */
  more?: ReactNode;
}) {
  const heading = icon ? (
    <div className="rq-kind">
      <span className="rq-ic" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <h1 className="rq-title">{title}</h1>
    </div>
  ) : (
    <h1 className="rq-title">{title}</h1>
  );
  return (
    <header className="rq-head">
      {more ? (
        <div className="rq-titled">
          {heading}
          {more}
        </div>
      ) : (
        heading
      )}
      {person && (
        <div className="rq-person">
          {person.to ? (
            // The name is the link people read; the face is the same link for a pointer.
            <Link className="rq-face" to={person.to} tabIndex={-1} aria-hidden="true">
              <Avatar id={person.id} name={person.name} />
            </Link>
          ) : (
            <span className="rq-face">
              <Avatar id={person.id} name={person.name} />
            </span>
          )}
          <div className="rq-pt">
            {person.to ? (
              <Link className="rq-name" to={person.to} aria-label={person.label ?? `${person.name}, @${person.handle}`} data-person-link>
                <b>{person.name}</b>
                <Icon name="chevron" />
              </Link>
            ) : (
              <span className="rq-name" data-person>
                <b>{person.name}</b>
              </span>
            )}
            {/* Who asks as the server checked it (D139), whole, since the name above is theirs to choose. */}
            {person.checked ? (
              <p className="pp-checked" data-asker={person.checked.address}>
                <span>{person.checked.address}</span>
                {person.checked.server && <span className="tag">From another server</span>}
              </p>
            ) : (
              <p className="rq-handle">@{person.handle}</p>
            )}
          </div>
        </div>
      )}
      {agent && (
        <div className="rq-person rq-agent" data-own-agent>
          <span className="rq-face">
            <AgentFace brand={agent.brand ?? null} color={colorFor(agent.id)} />
          </span>
          <div className="rq-pt">
            <span className="rq-name">
              <b>Your agent · {agent.name}</b>
            </span>
            {agent.maker && <p className="rq-handle">{agent.maker}</p>}
          </div>
        </div>
      )}
      {status && (
        <p className="rq-status" {...status.data}>
          {status.text}
        </p>
      )}
      {why && (
        // Every agent's words are a bubble beside its arch (D220, 2026-11-21 for a permission's
        // page, an ended request and a result to check, which had kept the quote).
        <div className="rq-say" data-why>
          <span className="rq-face">
            <AgentFace brand={say?.brand ?? null} color={colorFor(say?.id ?? why.who)} />
          </span>
          {clamp ? (
            <Words text={why.text} who={why.who} />
          ) : (
            <blockquote className="rq-bubble">
              <p>“{why.text}”</p>
              <small>{why.who}</small>
            </blockquote>
          )}
        </div>
      )}
    </header>
  );
}

/** The agent's words cut to two lines, with More when they run longer. */
function Words({ text, who }: { text: string; who: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [text, open]);
  return (
    <blockquote className="rq-bubble">
      <p ref={ref} className={open ? "" : "rq-clamp"}>“{text}”</p>
      <span className="rq-by">
        <small>{who}</small>
        {(long || open) && (
          <button type="button" className="lnk rq-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "Less" : "More"}
          </button>
        )}
      </span>
    </blockquote>
  );
}

/** Who asks, as a request card's first row (D220): their squircle, name and the address the server checked (D139). */
export function AskedBy({ person }: { person: HeaderPerson }) {
  const value = (
    <span className="rq-v">
      <Avatar id={person.id} name={person.name} />
      <span className="rq-pn">
        <b>{person.name}</b>
        {person.checked ? (
          <small className="pp-checked" data-asker={person.checked.address}>
            <span>{person.checked.address}</span>
            {person.checked.server && <span className="tag">From another server</span>}
          </small>
        ) : (
          <small>@{person.handle}</small>
        )}
      </span>
      {person.to && <Icon name="chevron" className="rq-chev" />}
    </span>
  );
  const inner = (
    <span className="rq-tap">
      <span className="rq-k">Asked by</span>
      {value}
    </span>
  );
  return person.to ? (
    <Link className="rq-row rq-who" to={person.to} aria-label={`Asked by ${person.label ?? `${person.name}, @${person.handle}`}`} data-person-link>
      {inner}
    </Link>
  ) : (
    <div className="rq-row rq-who" data-person>
      {inner}
    </div>
  );
}
