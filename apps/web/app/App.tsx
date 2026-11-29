// The shell: floating header with the four places and the account menu, and
// a polled inbox that keeps Home and its count current.
import { titled, useBrand } from "./brand";
import { appOptions } from "./deployment";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, apiPage, withCursor } from "./api";
import { Link, navigate, paths, returnPath, useLocation, type Route } from "./router";
import { useGuest, useReady, useSession } from "./session";
import { isConnected, isRevoked, needsReconnect, type Connection, type PermissionRequest, type ReviewItem } from "./types";
import { Avatar, Loading, Notice } from "./ui/bits";
import { Icon, type IconName } from "./ui/icons";
import { SeaPage } from "./ui/SeaPage";
import { Wordmark } from "./ui/Wordmark";
import { activeServer, chooseServer, otherServers, serverLabel, signOutEverywhere } from "./servers";
import { AccountPage } from "./pages/Account";
import { AccountNeeded, GuestBanner, guestCanOpen, signUpHref } from "./pages/Guest";

export interface Inbox {
  /** Waiting requests: the polled first page, then any further pages loaded. */
  requests: PermissionRequest[];
  reviews: ReviewItem[];
  connections: Connection[];
  /** Everything waiting, from the servers' `X-Total-Count`, else what is loaded. */
  total: number;
  /** Whether further pages can be loaded. */
  more: boolean;
  loadMore: () => Promise<void>;
  /**
   * Drop a request or result the owner just decided, at once: Home must not
   * list it while the next poll is still on its way.
   */
  settle: (id: string) => void;
  loaded: boolean;
  failed: boolean;
}

const empty: Inbox = { requests: [], reviews: [], connections: [], total: 0, more: false, loadMore: async () => {}, settle: () => {}, loaded: false, failed: false };
const InboxContext = createContext<Inbox>(empty);
export const useInbox = () => useContext(InboxContext);

const REQUESTS = "/v1/requests?role=owner&status=pending&limit=100";
const REVIEWS = "/v1/reviews?limit=100";

interface Polled {
  requests: PermissionRequest[];
  reviews: ReviewItem[];
  connections: Connection[];
  requestsNext: string | null;
  reviewsNext: string | null;
  requestsTotal: number | null;
  reviewsTotal: number | null;
}

interface Further {
  requests: PermissionRequest[];
  reviews: ReviewItem[];
  requestsNext: string | null;
  reviewsNext: string | null;
}

/** The earlier value when nothing changed, so a poll that finds nothing new re-renders nothing. */
const same = <T,>(before: T, after: T) => (JSON.stringify(before) === JSON.stringify(after) ? before : after);

/**
 * Polls what waits for the owner every ten seconds while the tab is visible:
 * the first page of each list, soonest to expire first. Further pages load on
 * request and are kept until something changes.
 */
function useInboxPoll(): Inbox {
  const { version } = useSession();
  const [polled, setPolled] = useState<Polled | null>(null);
  const [status, setStatus] = useState({ loaded: false, failed: false });
  const [further, setFurther] = useState<Further | null>(null);
  const timer = useRef<number | undefined>(undefined);
  // Decided here but perhaps still in a poll that was already on its way;
  // each is forgotten once a poll no longer lists it.
  const settled = useRef(new Set<string>());
  useEffect(() => {
    let alive = true;
    setFurther(null);
    const tick = async () => {
      window.clearTimeout(timer.current);
      let delay = 10_000;
      if (!document.hidden) {
        try {
          const [requests, reviews, connections] = await Promise.all([
            apiPage<PermissionRequest>(REQUESTS),
            apiPage<ReviewItem>(REVIEWS),
            api<Connection[]>("/v1/connections"),
          ]);
          if (alive) {
            const listed = new Set([...requests.items.map((r) => r.id), ...reviews.items.map((r) => r.review_id)]);
            for (const id of settled.current) if (!listed.has(id)) settled.current.delete(id);
            const open = requests.items.filter((r) => !settled.current.has(r.id));
            const unchecked = reviews.items.filter((r) => !settled.current.has(r.review_id));
            const less = (total: number | null, removed: number) => (total === null ? null : Math.max(0, total - removed));
            const next: Polled = {
              requests: open,
              reviews: unchecked,
              connections,
              requestsNext: requests.next,
              reviewsNext: reviews.next,
              requestsTotal: less(requests.total, requests.items.length - open.length),
              reviewsTotal: less(reviews.total, reviews.items.length - unchecked.length),
            };
            // Keep each list's identity while it is unchanged: pages group and sort from these.
            setPolled((before) =>
              !before
                ? next
                : same(before, {
                    ...next,
                    requests: same(before.requests, next.requests),
                    reviews: same(before.reviews, next.reviews),
                    connections: same(before.connections, next.connections),
                  }),
            );
            setStatus((s) => (s.loaded && !s.failed ? s : { loaded: true, failed: false }));
          }
        } catch {
          delay = 30_000;
          if (alive) setStatus((s) => (s.failed ? s : { ...s, failed: true }));
        }
      }
      if (alive) timer.current = window.setTimeout(tick, delay);
    };
    void tick();
    const visible = () => !document.hidden && void tick();
    document.addEventListener("visibilitychange", visible);
    return () => {
      alive = false;
      window.clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [version]);

  const requestsNext = further ? further.requestsNext : polled?.requestsNext ?? null;
  const reviewsNext = further ? further.reviewsNext : polled?.reviewsNext ?? null;
  const loading = useRef(false);
  const loadMore = useCallback(async () => {
    if (loading.current || (!requestsNext && !reviewsNext)) return;
    loading.current = true;
    try {
      const [requests, reviews] = await Promise.all([
        requestsNext ? apiPage<PermissionRequest>(withCursor(REQUESTS, requestsNext)) : null,
        reviewsNext ? apiPage<ReviewItem>(withCursor(REVIEWS, reviewsNext)) : null,
      ]);
      setFurther((f) => ({
        requests: [...(f?.requests ?? []), ...(requests?.items ?? [])],
        reviews: [...(f?.reviews ?? []), ...(reviews?.items ?? [])],
        requestsNext: requests?.next ?? null,
        reviewsNext: reviews?.next ?? null,
      }));
    } finally {
      loading.current = false;
    }
  }, [requestsNext, reviewsNext]);

  const settle = useCallback((id: string) => {
    settled.current.add(id);
    const keep = <T extends { id?: string; review_id?: string }>(items: T[]) => items.filter((i) => (i.review_id ?? i.id) !== id);
    const fewer = (n: number | null, before: unknown[], after: unknown[]) => (n === null ? null : Math.max(0, n - (before.length - after.length)));
    setPolled((p) => {
      if (!p) return p;
      const requests = keep(p.requests);
      const reviews = keep(p.reviews);
      if (requests.length === p.requests.length && reviews.length === p.reviews.length) return p;
      return { ...p, requests, reviews, requestsTotal: fewer(p.requestsTotal, p.requests, requests), reviewsTotal: fewer(p.reviewsTotal, p.reviews, reviews) };
    });
    setFurther((f) => (f ? { ...f, requests: keep(f.requests), reviews: keep(f.reviews) } : f));
  }, []);

  return useMemo(() => {
    if (!polled) return { ...empty, ...status, loadMore, settle };
    const requestIds = new Set(polled.requests.map((r) => r.id));
    const reviewIds = new Set(polled.reviews.map((r) => r.review_id));
    const requests = further ? [...polled.requests, ...further.requests.filter((r) => !requestIds.has(r.id))] : polled.requests;
    const reviews = further ? [...polled.reviews, ...further.reviews.filter((r) => !reviewIds.has(r.review_id))] : polled.reviews;
    const total = Math.max(polled.requestsTotal ?? 0, requests.length) + Math.max(polled.reviewsTotal ?? 0, reviews.length);
    return { requests, reviews, connections: polled.connections, total, more: !!(requestsNext || reviewsNext), loadMore, settle, ...status };
  }, [polled, further, status, requestsNext, reviewsNext, loadMore, settle]);
}

// Lives with the status union in types.ts now, and is re-exported here
// because two spellings of the same predicate is how the wire rename came to
// be missed in six files at once.
export { isConnected, isRevoked, needsReconnect };

type Place = "home" | "people" | "activity" | "";

function placeOf(route: Route): Place {
  switch (route.page) {
    case "home":
    case "request":
    case "review":
    case "question":
      return "home";
    case "activity":
    case "entry":
      return "activity";
    case "people":
      return "people";
    default:
      return "dir" in route ? "people" : "";
  }
}

function Header({ route, inbox }: { route: Route; inbox: Inbox }) {
  const { me, setup } = useReady();
  const brand = useBrand();
  const { path } = useLocation();
  const guest = useGuest();
  const waiting = inbox.total;
  const current = placeOf(route);
  // A phone has the places in a bar at the bottom, as the phone apps do
  // (D185). Home's count is the header's only red: decisions waiting for you.
  const items: [Place, string, string, string, ReactNode, IconName][] = [
    [
      "home",
      paths.home(),
      "Home",
      "Home",
      waiting ? (
        <>
          <span className="n" aria-hidden="true">
            {waiting >= 100 ? "99+" : waiting}
          </span>
          <span className="sr-only">, {waiting >= 100 ? "more than 99" : waiting} waiting for you</span>
        </>
      ) : null,
      "home",
    ],
    ["people", paths.people(), "People", "People", null, "users"],
    ["activity", paths.activity(), "Activity", "Activity", null, "activity"],
  ];
  // The server's address, under its name: names can be long and say nothing about where the server is.
  const address = hostOf(setup.mcp_url ?? setup.callback_url);
  // A deployment's own places, after the app's (D89); not for a guest, who has no account.
  const own = guest ? [] : (appOptions().nav ?? []);
  const ownCurrent = (to: string) => (path === to || path.startsWith(to + "/") ? "page" : undefined);
  return (
    <>
      <header className="topbar">
        <div className="nav appnav">
          {/* The server in use, as on the phones (D185); the build's static page, with no one signed in yet, names it only. */}
          {me.id ? (
            <ServerChip address={address} />
          ) : (
            <Link className="brand-link" to={paths.home()} aria-label={`${brand.name}, Home`} title={brand.wordmark ? undefined : address && address !== brand.name ? `${brand.name}, ${address}` : brand.name}>
              {brand.wordmark ? <Wordmark /> : <ServerName name={brand.name} address={address} />}
            </Link>
          )}
        <nav className="topnav" aria-label="Main navigation">
          {items.map(([key, to, text, short, badge, icon]) => (
            <Link key={key} to={to} aria-current={current === key ? "page" : undefined}>
              {/* Shown in the wide screen's sidebar (style D). */}
              <Icon name={icon} className="nav-ic" />
              <span className="long">{text}</span>
              <span className="short">{short}</span>
              {badge}
            </Link>
          ))}
          {/* Embassy's addition (D36): the server's admin, for admins, a place like the others. */}
          {setup.admin && !guest && (
            <Link className="nav-admin" to="/app/admin" aria-current={path === "/app/admin" || path.startsWith("/app/admin/") ? "page" : undefined}>
              <Icon name="shield" className="nav-ic" />
              <span className="long">Admin</span>
              <span className="short">Admin</span>
            </Link>
          )}
          {own.map((place) => (
            <Link key={place.to} to={place.to} aria-current={ownCurrent(place.to)}>
              <Icon name="dot" className="nav-ic" />
              <span className="long">{place.label}</span>
              <span className="short">{place.short ?? place.label}</span>
            </Link>
          ))}
        </nav>
        <AccountMenu name={me.display_name} handle={me.handle} id={me.id} guest={guest ? me.email : ""} admin={!!setup.admin} password={setup.password !== false} developers={!!setup.developers && !guest} />
      </div>
    </header>
      <TabBar>
        {items.map(([key, to, , short, badge, icon]) => (
          <Link key={key} to={to} aria-current={current === key ? "page" : undefined}>
            <span className="tb-ic">
              <Icon name={icon} />
              {badge}
            </span>
            {short}
          </Link>
        ))}
        {own.map((place) => (
          <Link key={place.to} to={place.to} aria-current={ownCurrent(place.to)}>
            <span className="tb-ic">
              <Icon name="dot" />
            </span>
            {place.short ?? place.label}
          </Link>
        ))}
      </TabBar>
    </>
  );
}

/**
 * A phone's places, in a bar at the bottom (D185), which floats above the
 * browser's own toolbar and stays there while you scroll (D196): hiding it
 * on scroll fought Safari's toolbar, which shrinks as you scroll too.
 */
function TabBar({ children }: { children: ReactNode }) {
  return (
    <nav className="tabbar" aria-label="Places">
      {children}
    </nav>
  );
}

/** A server without a wordmark: its initial, its name and, smaller, its address. Long names end in "…". */
function ServerName({ name, address }: { name: string; address: string }) {
  return (
    <span className="srv">
      <span className="srv-tile" aria-hidden="true">
        {(name.trim()[0] || "?").toUpperCase()}
      </span>
      <span className="srv-text">
        <span className="srv-name">{name}</span>
        {address && address !== name && <span className="srv-addr">{address}</span>}
      </span>
    </span>
  );
}

function hostOf(url: string | null | undefined): string {
  try {
    return url ? new URL(url).host : "";
  } catch {
    return "";
  }
}

/** Everything waiting for your decision, soonest to expire first. */
export function waitingItems(inbox: Inbox) {
  return [
    ...inbox.requests.map((r) => ({ id: r.id, kind: "request" as const, expires: r.expires_at, who: r.requester, request: r, review: undefined })),
    ...inbox.reviews.map((r) => ({
      id: r.review_id,
      kind: "review" as const,
      expires: r.expires_at,
      who: r.requester ?? { id: r.review_id, handle: "", display_name: "Someone" },
      request: undefined,
      review: r,
    })),
  ].sort((a, b) => a.expires.localeCompare(b.expires));
}

/** A popover's open state, closed by a press outside or Escape. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return { open, setOpen, wrap };
}

/** A server's mark: this server's icon (the deployment's, else Embassy's app icon, whole), another server's initial on slate. */
function ServerMark({ origin }: { origin: string | null }) {
  const brand = useBrand();
  if (origin) return <span className="srv-tile" aria-hidden="true">{(serverLabel(origin)[0] ?? "?").toUpperCase()}</span>;
  return brand.favicon ? <img className="srv-ic" src={brand.favicon} alt="" /> : <span className="srv-ic own" aria-hidden="true" />;
}

/**
 * The server in use, at the top left as on the phones (D185): its mark, its
 * name and a menu of the servers this browser signs in to (D152), with adding
 * one. A guest, who has no account to take elsewhere, sees the chip only.
 */
function ServerChip({ address }: { address: string }) {
  const brand = useBrand();
  const guest = useGuest();
  const other = activeServer();
  const { open, setOpen, wrap } = usePopover();
  const name = other ? serverLabel(other) : brand.name;
  if (guest)
    return (
      <div className="srvchip">
        <span className="srv-btn">
          <ServerMark origin={null} />
          <span className="srv-name">{name}</span>
        </span>
      </div>
    );
  const row = (origin: string | null, label: string, sub?: string) => (
    <button key={origin ?? ""} type="button" className="mi srv-mi" aria-current={origin === other ? "true" : undefined} onClick={() => (origin === other ? setOpen(false) : void switchTo(origin))}>
      <ServerMark origin={origin} />
      <span className="srv-text">
        <span className="srv-name">{label}</span>
        {sub && sub !== label && <span className="srv-addr">{sub}</span>}
      </span>
      {origin === other && <Icon name="check" className="srv-on" />}
    </button>
  );
  return (
    <div className="srvchip" ref={wrap}>
      <button type="button" className="srv-btn" aria-expanded={open} aria-haspopup="true" aria-label={`Server: ${name}`} title={other ? undefined : address && address !== name ? `${name}, ${address}` : undefined} onClick={() => setOpen(!open)}>
        <ServerMark origin={other} />
        <span className="srv-name">{name}</span>
        <Icon name="chevron" className="srv-chev" />
      </button>
      {open && (
        <div className="menu srv-menu" role="group" aria-label="Servers">
          <div className="menu-items">
            {row(null, brand.name, address)}
            {otherServers().map((origin) => row(origin, serverLabel(origin)))}
            <a className="mi" href="/app/servers/add">
              <Icon name="plus" />
              Use another server…
            </a>
          </div>
        </div>
      )}
    </div>
  );
}

/** Switching to another server, or back to this one (D152): the next page calls it. */
async function switchTo(origin: string | null) {
  await chooseServer(origin);
  location.assign("/app/home");
}

function AccountMenu({ name, handle, id, guest = "", admin = false, password = true, developers = false }: { name: string; handle: string; id: string; guest?: string; admin?: boolean; password?: boolean; developers?: boolean }) {
  const { signOut } = useSession();
  const other = activeServer();
  const { open, setOpen, wrap } = usePopover();
  // The build's static page: a grey avatar in the button's place, with nothing to press yet.
  if (!id)
    return (
      <div className="acct">
        <span className="avbtn" aria-hidden="true">
          <Avatar id="" name="" />
        </span>
      </div>
    );
  return (
    <div className="acct" ref={wrap}>
      <button type="button" className="avbtn" aria-expanded={open} aria-haspopup="true" aria-label="Your account" onClick={() => setOpen(!open)}>
        <Avatar id={id} name={name} me />
        {/* Who you are, at the foot of the wide screen's sidebar (style D). */}
        <span className="acct-who" aria-hidden="true">
          <b>{guest || name}</b>
          <small>{guest ? "Without an account" : "@" + handle}</small>
        </span>
      </button>
      {open && (
        <div className="menu acct-menu" role="group" aria-label="Your account">
          <div className="acct-h">
            <Avatar id={id} name={name} me />
            <div>
              <b>{guest || name}</b>
              <span>{guest ? "Without an account" : "@" + handle + (other ? " on " + serverLabel(other) : "")}</span>
            </div>
          </div>
          <div className="menu-items">
            {/* Connectors and Agents open from Home's cards (D182). */}
            {guest ? (
              <>
                <a className="mi" href={signUpHref()}>
                  <Icon name="person" />
                  Create an account
                </a>
              </>
            ) : (
              <>
                <Link className="mi" to={paths.account()} onClick={() => setOpen(false)}>
                  <Icon name="gear" />
                  Your account
                </Link>
                {/* Embassy's addition (D36, D40): changing your password (`/account/password` opens the Password section of Your account), while passwords sign in, and, for admins, the admin pages; another server's own, with one in use (D152). */}
                {password && (
                  <a className="mi" href={(other ?? "") + "/account/password"}>
                    <Icon name="key" />
                    Change password
                  </a>
                )}
                {/* Embassy's addition (D212): the developer portal, while this server's custom connectors are on. */}
                {developers && !other && (
                  <Link className="mi" to="/app/developers" onClick={() => setOpen(false)}>
                    <Icon name="gear" />
                    Custom connectors
                  </Link>
                )}
                {/* This server's admin is in the header, and here on a phone, where the bottom bar has room for the places only; another server's is here. */}
                {admin && !other && (
                  <Link className="mi narrow-only" to="/app/admin" onClick={() => setOpen(false)}>
                    <Icon name="shield" />
                    Server admin
                  </Link>
                )}
                {admin && other && (
                  <a className="mi" href={other + "/app/admin"}>
                    <Icon name="shield" />
                    Server admin
                  </a>
                )}
              </>
            )}
            <button type="button" className="mi" onClick={signOut}>
              <Icon name="signout" />
              {other ? "Sign out of " + serverLabel(other) : "Sign out"}
            </button>
            {!guest && otherServers().length > 0 && (
              <button type="button" className="mi" onClick={() => void signOutEverywhere(signOut)}>
                <Icon name="signout" />
                Sign out of all servers
              </button>
            )}
          </div>
          {guest && <p className="menu-foot">Signing out ends this visit. The link in your email opens it again.</p>}
        </div>
      )}
    </div>
  );
}

export function SignIn({ message, notice }: { message: string; notice?: ReactNode }) {
  // Embassy (D40): from the router, which knows the address on the server too.
  const target = returnPath(useLocation().path);
  return (
    <SeaPage>
      <h1 className="gate-h">Sign in to {useBrand().name}</h1>
      <p className="gate-sub">You were signed out. Sign in again to go on.</p>
      {message && <Notice tone="error">{message}</Notice>}
      {notice}
      <div className="gate-stack">
        <a className="b primary" href={"/auth/login?return_to=" + encodeURIComponent(target)}>
          Sign in
        </a>
        {/* Embassy's addition (D152): the other servers this browser signs in to, and adding one. */}
        {otherServers().map((origin) => (
          <button key={origin} type="button" className="b" onClick={() => void switchTo(origin)}>
            Continue on {serverLabel(origin)}
          </button>
        ))}
        <a className="b" href="/app/servers/add">
          Use another server
        </a>
      </div>
    </SeaPage>
  );
}

/**
 * What a place shows instead of its page (Embassy's change, D40: the places
 * themselves are routes now): a guest outside what a guest can open, and a
 * new account that has not chosen its username yet.
 */
export function PageGate({ route, children }: { route: Route; children: ReactNode }) {
  const { me } = useReady();
  // Anyone may read the privacy policy and terms.
  if (route.page === "legal") return <>{children}</>;
  // A guest has no username to choose, and only the places a guest can use.
  if (me.guest) {
    if (!guestCanOpen(route)) return <AccountNeeded />;
  } else if (!me.handle_confirmed) {
    // A username comes first: people find you by it, and it cannot change.
    return <AccountPage onboarding />;
  }
  return <>{children}</>;
}

/** A template’s old page opens People on its side. */
export function TemplateRedirect({ dir, slug }: { dir: "out" | "in"; slug: string }) {
  useEffect(() => {
    const to = paths.people(dir === "out" ? "yours" : "theirs");
    navigate(to, { replace: true });
  }, [dir, slug]);
  return <Loading />;
}

export function pageTitle(route: Route, guest = false) {
  if (guest && (route.page === "connections" || route.page === "connection")) return "Your connectors";
  if ("dir" in route || route.page === "people") return "People";
  if (route.page === "legal") return route.doc === "privacy" ? "Privacy" : "Terms";
  return {
    home: "Home",
    request: "Home",
    review: "Home",
    question: "Home",
    connections: "Connectors",
    connection: "Connectors",
    agents: "Agents",
    assistant: "Agents",
    allow: "Agents",
    activity: "Activity",
    entry: "Activity",
    account: "Account",
    share: "Shared with you",
    admin: "Server admin", // Embassy's addition (D40).
    developers: "Custom connectors", // Embassy's addition (D212).
  }[route.page];
}

/** The signed-in app: header and the current page (or, in the build, a stand-in for it). */
export function Workspace({ route, notice, page }: { route: Route; notice: ReactNode; page: ReactNode }) {
  const inbox = useInboxPoll();
  const guest = useGuest();
  const title = pageTitle(route, guest);
  // An account's page names the tab after the account itself, once it has loaded.
  const ownTitle = route.page === "connection";
  useEffect(() => {
    if (!ownTitle) document.title = titled(title);
  }, [title, ownTitle]);
  // Safari on iOS shows :active styles only on a page that listens for touches.
  useEffect(() => {
    const none = () => {};
    document.addEventListener("touchstart", none, { passive: true });
    return () => document.removeEventListener("touchstart", none);
  }, []);
  return (
    <InboxContext.Provider value={inbox}>
      <div className="shell">
        <div className="top-band" aria-hidden="true" />
        <Header route={route} inbox={inbox} />
        <main className="main" id="main" tabIndex={-1}>
          {guest && <GuestBanner />}
          {notice}
          {page}
        </main>
      </div>
    </InboxContext.Provider>
  );
}

