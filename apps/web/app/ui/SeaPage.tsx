// The page for screens outside the signed-in app, such as sign-in (D194): one
// frosted card on the sea, the deployment's own wordmark above it when it names
// a brand (without one, the server chip under the card names the server), and
// whatever goes under it.
import type { ReactNode } from "react";
import { brandNamed } from "../brand";
import { Wordmark } from "./Wordmark";

/**
 * `card` sets a long form, such as setup, on a wider card.
 * `center` centres a card that only says something, with its button.
 * `below` goes under the card: the way to make an account, the server in use, the small links.
 * `open` sets a screen with its own card, such as an agent's consent, on the sea itself (D177).
 */
export function SeaPage({
  children,
  card = false,
  center = false,
  open = false,
  below,
}: {
  children: ReactNode;
  card?: boolean;
  center?: boolean;
  open?: boolean;
  below?: ReactNode;
}) {
  return (
    <div className="shell sea-page">
      <main className="signin gate" id="main">
        {open ? (
          <div className="signin-open">{children}</div>
        ) : (
          <>
            {brandNamed() && (
              <div className="gate-mark">
                <Wordmark />
              </div>
            )}
            <div className={"gate-card card" + (card ? " wide" : "") + (center ? " center" : "")}>{children}</div>
            {below}
          </>
        )}
      </main>
    </div>
  );
}
