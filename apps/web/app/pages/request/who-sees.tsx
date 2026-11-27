// Who sees what a request gets (D142, D169): the company that makes the
// asking agent, from where the server reached it, and that ending access
// later does not delete what was already shared.
import { possessive } from "../../format";
import type { AssistantMaker, PermissionRequest } from "../../types";

/** A few words after the assistant's name: "by Anthropic", "from example.com". Empty when nothing is known. */
export function makerLabel(maker: AssistantMaker | null | undefined): string {
  if (!maker) return "";
  switch (maker.kind) {
    case "company":
      return maker.name ? `by ${maker.name}` : `from ${maker.domain}`;
    case "local":
      return "running locally";
    case "other_server":
      return `on ${maker.server}`;
    default:
      return "";
  }
}

/** Who else sees what the requester gets, in one sentence (D169). */
export function companyLine(maker: AssistantMaker | null | undefined, agent: string | null, first: string): string {
  const theirs = possessive(first) + " agent";
  switch (maker?.kind) {
    case "company":
      return maker.name
        ? agent
          ? `${first} uses ${agent}. ${maker.name}, its maker, also sees what ${first} gets.`
          : `${maker.name} makes ${theirs} and also sees what ${first} gets.`
        : `${theirs} signs in from ${maker.domain}. Whoever runs it also sees what ${first} gets.`;
    case "local":
      return `${theirs} runs on ${possessive(first)} own computer. What ${first} gets goes there, and to any AI service it uses.`;
    case "other_server":
      return `${theirs} is on ${maker.server}. That server and the company behind the agent also see what ${first} gets.`;
    case "this_server":
      return `${first} asked from this app, not through an AI agent.`;
    default:
      return `This server can’t tell who makes ${theirs}. Whoever it is also sees what ${first} gets.`;
  }
}

/**
 * The line under the request card: who else sees what is shared. Ending
 * access later doesn't delete copies already shared, which the line's
 * description says for screen readers and its title on hover.
 */
export function CompanyLine({ r, first }: { r: PermissionRequest; first: string }) {
  const copies = `Ending access later stops new uses, but it doesn’t delete copies already shared: they stay with ${first} and with the agent’s maker.`;
  return (
    <p className="rq-company" data-who-sees={r.agent_maker?.kind ?? "unknown"} title={copies}>
      {companyLine(r.agent_maker, r.agent_name ?? null, first)}
      <span className="sr-only"> {copies}</span>
    </p>
  );
}
