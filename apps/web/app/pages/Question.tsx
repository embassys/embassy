// Questions for your agents (D259): another person's agent, or one of your
// own, asks your agents something; you approve it here before any of them
// sees it. Home lists those that wait (`QuestionsForAgents`), and each has a
// page of its own (`QuestionPage`).
import type { QuestionOut } from "@embassys/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, APIError } from "../api";
import { ago, day, firstName } from "../format";
import { joinAnd } from "../plain";
import { Link, paths } from "../router";
import { useLoad, useReady } from "../session";
import { Avatar, Notice } from "../ui/bits";
import { Icon } from "../ui/icons";
import { brandOfMaker } from "../ui/agentMark";
import { Loading } from "../ui/bits";
import { RequestHead } from "./request/Head";

const PENDING = "/v1/questions?status=pending&limit=50";
const PENDING_KEY = ["questions", "pending"] as const;

/**
 * The questions waiting for you, polled every 15 seconds while Home shows,
 * on a server that has questions on (D260). A server without them answers
 * 404, so any failure is none to show.
 */
export function usePendingQuestions(): QuestionOut[] {
  const { setup } = useReady();
  const query = useQuery({
    queryKey: PENDING_KEY,
    enabled: setup.questions !== false,
    queryFn: () => api<QuestionOut[]>(PENDING, "GET", undefined, { expected: [404] }).catch(() => []),
    refetchInterval: 15_000,
  });
  return query.data ?? [];
}

/** Who asks, as a line: "Max Moreau's Claude", or "Your Claude" for your own agent. */
export function askerLine(q: QuestionOut): string {
  return q.self ? `Your ${q.asker_agent.name}` : `${q.asker.display_name || "@" + q.asker.handle}’s ${q.asker_agent.name}`;
}

/** The agents it goes to: "your ChatGPT", "your ChatGPT and OpenClaw". */
export function recipientsLine(q: QuestionOut): string {
  return "your " + joinAnd([...new Set(q.recipients.map((r) => r.name))]);
}

/** Home's section: the questions waiting for you to approve. */
export function QuestionsForAgents({ chosen }: { chosen?: string }) {
  const questions = usePendingQuestions();
  if (!questions.length) return null;
  return (
    <section className="hsec" aria-labelledby="h-questions" data-questions>
      <div className="hsh">
        <h2 id="h-questions">Questions for your agents</h2>
        <span className="n">{questions.length}</span>
      </div>
      <ul className="slist hlist">
        {questions.map((q) => (
          <li key={q.id} className="hrow-li" data-question={q.id}>
            <Link className={"hrow" + (q.id === chosen ? " on" : "")} to={paths.question(q.id)} aria-current={q.id === chosen ? "true" : undefined}>
              <span className="face">
                <Avatar id={q.asker.id} name={q.asker.display_name || q.asker.handle} />
                <span className="face-b agent" aria-hidden="true">
                  <Icon name="bot" />
                </span>
              </span>
              <span className="t">
                <span className="t1">
                  <b>{askerLine(q)}</b> asks {recipientsLine(q)}
                </span>
                <span className="t2">“{q.question}”</span>
              </span>
              <span className="when">{ago(q.created_at)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What a question's status means, in a line. */
function statusText(q: QuestionOut): string {
  switch (q.status) {
    case "pending":
      return `Waits for you until ${day(q.expires_at)}. None of your agents sees it until you approve it.`;
    case "sent":
      return `Sent ${q.decided_at ? ago(q.decided_at) : ""}. Waiting for an answer.`;
    case "answered":
      return "Answered.";
    case "denied":
      return "You did not send it.";
    case "undeliverable":
      return "None of these agents takes questions now, so it was not sent.";
    case "expired":
      return "It ended without an answer.";
    default:
      return "";
  }
}

/** One question: who asks, which of your agents, the question, and Approve or Deny while it waits. */
export function QuestionPage({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const loaded = useLoad(
    async () => {
      try {
        return await api<QuestionOut>("/v1/questions/" + encodeURIComponent(id), "GET", undefined, { expected: [404] });
      } catch (e) {
        if (e instanceof APIError && e.status === 404) return null;
        throw e;
      }
    },
    [id],
  );
  const [decided, setDecided] = useState<QuestionOut | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const back = (
    <Link className="back-lnk" to={paths.home()}>
      <Icon name="back" />
      Home
    </Link>
  );
  const q = decided ?? loaded.data;
  if (!q)
    return (
      <div className="narrow wide detail">
        {back}
        {loaded.data === null ? <Notice>There is no such question for you.</Notice> : loaded.error ? <Notice tone="error">{loaded.error}</Notice> : <Loading />}
      </div>
    );
  const decide = async (how: "approve" | "deny") => {
    setBusy(true);
    setError("");
    try {
      setDecided(await api<QuestionOut>(`/v1/questions/${encodeURIComponent(q.id)}/${how}`, "POST", {}, { expected: [404, 409] }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      loaded.reload();
      setDecided(null);
    } finally {
      setBusy(false);
      await queryClient.invalidateQueries({ queryKey: PENDING_KEY });
    }
  };
  const agents = [...new Set(q.recipients.map((r) => r.name))];
  const person = q.asker.display_name || q.asker.handle;
  return (
    <div className="narrow wide detail">
      {back}
      <article className="rq" data-question-page={q.id} data-status={q.status}>
        <RequestHead
          title={`${q.self ? `Your ${q.asker_agent.name}` : firstName(person) + "’s agent"} has a question for ${recipientsLine(q)}`}
          person={q.self ? null : { id: q.asker.id, name: person, handle: q.asker.handle, label: `${person}, @${q.asker.handle}` }}
          agent={q.self ? { id: q.asker_agent.name, name: q.asker_agent.name, maker: q.asker_agent.agent_maker.name ?? "", brand: brandOfMaker(q.asker_agent.agent_maker) } : null}
          status={{ text: statusText(q), data: { "data-question-status": q.status } }}
          why={{ text: q.question, who: `What ${q.asker_agent.name} asks` }}
          say={{ id: q.asker_agent.name, brand: brandOfMaker(q.asker_agent.agent_maker) }}
        />
        <section className="psec" aria-labelledby={`to-${q.id}`}>
          <h2 id={`to-${q.id}`}>Goes to</h2>
          <ul className="slist">
            {q.recipients.map((r) => (
              <li key={r.name + (r.credential_id ?? "")} className="hrow" data-recipient={r.name}>
                <span className="t">
                  <span className="t1">
                    <b>{r.name}</b>
                  </span>
                  <span className="t2">{r.answered ? "Answered" : q.status === "sent" || q.status === "answered" ? "No answer yet" : "Takes questions"}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
        {q.answers.length > 0 && (
          <section className="psec" aria-labelledby={`answers-${q.id}`}>
            <h2 id={`answers-${q.id}`}>Answers</h2>
            {q.answers.map((a) => (
              <blockquote key={a.agent_name + a.answered_at} className="rq-bubble" data-answer={a.agent_name}>
                <p>{a.answer}</p>
                <small>
                  {a.agent_name}, {ago(a.answered_at)}
                </small>
              </blockquote>
            ))}
          </section>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        {q.status === "pending" && (
          <div className="rq-actions">
            <button type="button" className="b tint" onClick={() => void decide("deny")} disabled={busy}>
              Deny
            </button>
            <button type="button" className="b primary" onClick={() => void decide("approve")} disabled={busy}>
              Send to {joinAnd(agents)}
            </button>
          </div>
        )}
      </article>
    </div>
  );
}
