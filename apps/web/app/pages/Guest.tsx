// Answering as a guest: someone an assistant asked by email, who has no
// account yet, opened the invite's link (`/app/guest#egl_…`). They see only
// what a guest can do: what waits for them, what they share, Activity and the
// accounts to answer with. Signing up with the same email keeps all of it.
import { brand } from "../brand";
import type { Route } from "../router";
import { returnPath } from "../router";
import { useReady } from "../session";
import { Notice } from "../ui/bits";
import { Icon } from "../ui/icons";

/** Where Embassys' phone app is offered, which the invite email links to too. */
export const APP_DOWNLOAD_URL = "https://embassys.ai/app";

/** Where the phone app is offered: the deployment's own address (D89), else Embassys'. */
export const appDownloadUrl = () => brand().appUrl ?? APP_DOWNLOAD_URL;

/** The usual sign-in, which offers sign-up; back to Home afterwards. */
export const signUpHref = (path = "/app/home") => "/auth/login?return_to=" + encodeURIComponent(returnPath(path));

/** Whether a guest can open this page: the places that need an account are left out. */
export function guestCanOpen(route: Route) {
  switch (route.page) {
    case "home":
    case "request":
    case "review":
    case "activity":
    case "entry":
    case "connections":
    case "connection":
      return true;
    case "list":
    case "person":
    case "template":
    case "permission":
      return route.dir === "out";
    default:
      return false;
  }
}

/** The calm line at the top of every page while answering without an account. */
export function GuestBanner() {
  const { me } = useReady();
  return (
    <section className="guest-bar" aria-label="Answering without an account" data-guest-banner>
      <span className="guest-ic" aria-hidden="true">
        <Icon name="person" />
      </span>
      <div className="guest-t">
        <p>
          You’re answering as <b>{me.email}</b> without an account.
        </p>
        <p className="d">Sign up with this email address and everything here stays with your new account.</p>
      </div>
      <a className="b sm primary" href={signUpHref()} data-create-account>
        Create an account
      </a>
    </section>
  );
}

/** A page that needs an account, reached by an old link or a typed address. */
export function AccountNeeded() {
  return (
    <div className="narrow wide detail" data-account-needed>
      <Notice>
        Create an account with your email address to do this. <a href={signUpHref()}>Create an account</a>
      </Notice>
    </div>
  );
}
