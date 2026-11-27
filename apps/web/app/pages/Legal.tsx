// The server's own privacy policy and terms (`/app/privacy`, `/app/terms`):
// a plain description of what this software keeps, filled in with the
// server's name and contact. Anyone may read them, signed in or not, and
// Google's consent screen links to the privacy policy. `/privacy` and
// `/terms` open them, or the admin's own pages when the admin set them.
import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import type { Load } from "../data";
import { Link, paths } from "../router";
import { Loading, Notice } from "../ui/bits";

export interface Legal {
  server_name: string;
  public_url: string;
  /** Who to write to; null when no admin has an email to show. */
  contact: string | null;
  /** Who delivers email: a provider ID, `central`, or null for nobody. */
  mail_via: string | null;
  /** The central that sends the server's email, by name (D112). */
  central_name: string | null;
}

export const legalQuery: Load<Legal> = {
  queryKey: ["legal"],
  queryFn: () => api<Legal>("/app/api/legal"),
};

export function LegalPage({ doc }: { doc: "privacy" | "terms" }) {
  const { data, error } = useQuery(legalQuery);
  if (error) return <Notice tone="error">{error.message}</Notice>;
  if (!data) return <Loading />;
  return <div className="narrow legal">{doc === "privacy" ? <Privacy legal={data} /> : <Terms legal={data} />}</div>;
}

function Contact({ legal }: { legal: Legal }) {
  return legal.contact ? <a href={`mailto:${legal.contact}`}>{legal.contact}</a> : <>the person who invited you</>;
}

function Privacy({ legal }: { legal: Legal }) {
  const name = legal.server_name;
  return (
    <article className="pane legal-doc">
      <h1>Privacy at {name}</h1>
      <p className="note">{legal.public_url}</p>
      <p>
        {name} is a private server run by <Contact legal={legal} /> for the people they invite. It runs Embassy, open-source software that lets the AI
        agents you choose use the accounts you connect, with every use recorded. Embassys, the makers of Embassy, do not run this server and cannot see
        its data.
      </p>
      <h2>What it keeps</h2>
      <ul>
        <li>Your account: your name, email address and a hash of your password, and your sign-in sessions with the browser and IP address they came from.</li>
        <li>Accounts you connect, such as Google: the account’s ID and email address, and the tokens it gives this server, stored encrypted.</li>
        <li>
          The agents you allow, and a log of each request they or you make: who asked, for what kind of data, when, and whether it worked. The log does
          not keep the data itself.
        </li>
      </ul>
      <h2>Google data</h2>
      <p>
        If you connect a Google account, the server reads its data, such as your calendar, only when you or an agent you allowed asks, to answer that
        request, and passes the answer to whoever asked. It does not store that data, sell it or use it for anything else. {name}’s use and transfer of
        information received from Google APIs adheres to the{" "}
        <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use
        requirements.
      </p>
      <h2>Who else sees it</h2>
      <ul>
        <li>The hosting provider this server runs on processes its requests and stores its database.</li>
        <li>The agents you allow receive the answers to their requests.</li>
        {legal.mail_via !== null && (
          <li>
            Invites and password links are emailed through {legal.mail_via === "central" ? `${legal.central_name ?? "its"} central` : legal.mail_via}, which
            sees the address and the link in each message.
          </li>
        )}
      </ul>
      <h2>Your choices</h2>
      <p>
        Disconnect an account at any time; the server deletes its tokens and asks the provider to revoke them. Delete your account, and everything about
        you, on your account page; it happens at once. Questions go to <Contact legal={legal} />.
      </p>
      <p className="note">
        <a href="/terms">Terms</a> · <Link to={paths.home()}>{name}</Link>
      </p>
    </article>
  );
}

function Terms({ legal }: { legal: Legal }) {
  const name = legal.server_name;
  return (
    <article className="pane legal-doc">
      <h1>Terms of {name}</h1>
      <p className="note">{legal.public_url}</p>
      <p>
        {name} is a private server run by <Contact legal={legal} />. You can use it if they invited you.
      </p>
      <ul>
        <li>Connect only accounts that are yours, and allow only agents you trust with them. You are responsible for what you ask them to do.</li>
        <li>The admin can change or stop the server and remove accounts at any time.</li>
        <li>
          The server is provided as it is, without any warranty. The admin is not liable for lost data, missed events or what agents do with the access you
          give them.
        </li>
        <li>
          How the server handles your data is in its <a href="/privacy">privacy policy</a>.
        </li>
      </ul>
      <p>
        Questions go to <Contact legal={legal} />.
      </p>
      <p className="note">
        <a href="/privacy">Privacy</a> · <Link to={paths.home()}>{name}</Link>
      </p>
    </article>
  );
}
