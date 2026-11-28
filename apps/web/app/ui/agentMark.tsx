// An agent drawn with its maker's own mark: Claude for an agent from
// claude.ai or Anthropic, ChatGPT for one from chatgpt.com or OpenAI, Muse for
// one from muse.ai or agent.meta.ai, Meta's. The mark is picked from who the
// agent is, never from the name it chose, which anyone can set: the server's
// `agent_maker` on a request and on your own agents (D257), and else the host
// of your agent's client ID (the address of its metadata document). Any other
// agent keeps its face. In style D every agent is
// the pink arch; a known maker's mark sits small on its corner (D219). The
// Claude mark is the Claude Spark from Anthropic's press kit; the ChatGPT mark
// is OpenAI's Blossom from the logo pack on its brand page
// (https://openai.com/brand/), used unchanged and only to label ChatGPT as a
// connected agent, under OpenAI's marks usage terms (D180). The Muse mark is
// the squiggle from muse.ai's own icon (`/images/favicon/app-squiggle.svg`):
// the same path and gradient, its colours in sRGB, drawn as elements so that
// each face has its gradient's id of its own (D252).
import type { AssistantMaker } from "../types";
import { useId } from "react";
import { Agent } from "./icons";

export type AgentBrand = "claude" | "chatgpt" | "muse";

const MARKS: Record<Exclude<AgentBrand, "muse">, { viewBox: string; body: string; label: string }> = {
  claude: { viewBox: "0 0 94 94", label: "Claude", body: "<path d=\"M18.7657 62.4437L37.1822 52.1167L37.4857 51.2122L37.1822 50.7085H36.2715L33.1852 50.5208L22.6615 50.2391L13.5545 49.8636L4.70044 49.3942L2.47428 48.9248L0.399902 46.1553L0.602281 44.794L2.47428 43.5266L5.15579 43.7613L11.0754 44.1837L19.98 44.794L26.4055 45.1695L35.9679 46.1553H37.4857L37.6881 45.545L37.1822 45.1695L36.7774 44.794L27.5692 38.5508L17.6021 31.9791L12.3908 28.1769L9.60812 26.2524L8.19147 24.4686L7.58433 20.5256L10.1141 17.7091L13.5545 17.9438L14.4146 18.1785L17.9056 20.8542L25.343 26.6279L35.0572 33.7629L36.4739 34.9364L37.0443 34.5514L37.1316 34.2792L36.4739 33.1996L31.212 23.6706L25.596 13.9539L23.0663 9.91695L22.4086 7.52296C22.1538 6.51831 22.0038 5.68714 22.0038 4.65957L24.8877 0.716544L26.5067 0.200195L30.4025 0.716544L32.0215 2.12477L34.4501 7.66379L38.3458 16.3478L44.4172 28.1769L46.188 31.6975L47.1493 34.9364L47.5035 35.9222H48.1106V35.3589L48.6166 28.6933L49.5273 20.5256L50.438 10.0108L50.7415 7.05356L52.2088 3.48605L55.1433 1.56148L57.42 2.64112L59.292 5.31674L59.039 7.05356L57.926 14.2824L55.7504 25.5952L54.3337 33.1996H55.1433L56.1046 32.2138L59.9497 27.1442L66.3752 19.0704L69.2085 15.8784L72.5478 12.3579L74.6728 10.668H78.7203L81.6548 15.0804L80.3394 19.6337L76.1906 24.8911L72.7502 29.3504L67.8172 35.9595L64.7562 41.2734L65.0307 41.7118L65.7681 41.6489L76.8989 39.255L82.9197 38.1753L90.1041 36.9549L93.3422 38.457L93.6963 40.006L92.4315 43.151L84.7411 45.0287L75.7353 46.8594L62.3244 50.0164L62.1759 50.1358L62.3512 50.3958L68.399 50.9432L70.9794 51.084H77.3037L89.0922 51.9759L92.1785 53.9944L93.9999 56.4822L93.6963 58.4068L88.9404 60.8008L82.5655 59.2987L67.6401 55.7312L62.5301 54.4638H61.8217V54.8862L66.0717 59.064L73.9139 66.1051L83.6786 75.2116L84.1845 77.4648L82.9197 79.2485L81.6042 79.0608L73.0032 72.5829L69.6639 69.6726L62.1759 63.3356H61.67V63.9928L63.3902 66.5276L72.5478 80.2812L73.0032 84.5059L72.3454 85.8672L69.9675 86.7121L67.3871 86.2427L61.9735 78.6852L56.4587 70.2359L52.0064 62.6315L51.4687 62.971L48.8189 91.2654L47.6047 92.7206L44.7714 93.8002L42.3934 92.0164L41.1286 89.1061L42.3934 83.3324L43.9113 75.8219L45.1255 69.8604L46.2386 62.4437L46.9184 59.9661L46.8583 59.8003L46.3153 59.8916L40.7238 67.5603L32.2239 79.0608L25.4948 86.2427L23.8758 86.8999L21.0931 85.4447L21.3461 82.863L22.9145 80.5629L32.2239 68.7338L37.8399 61.3641L41.4594 57.1337L41.4242 56.5218L41.2244 56.5048L16.489 72.6299L12.0873 73.1932L10.1647 71.4094L10.4176 68.4991L11.3283 67.5603L18.7657 62.4437Z\" fill=\"#D97757\"/>" },
  chatgpt: { viewBox: "0 0 716 716", label: "ChatGPT", body: "<path d=\"M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z\" fill=\"black\"/>" },
};

// Muse's squiggle is drawn as elements, not markup: its gradient needs an id
// of each face's own, as ids are page-wide.
const MUSE_PATH = "M24.6257 16.1214C28.2365 16.1214 30.8187 18.9408 30.8187 23.3643C30.8185 27.7868 30.1055 31.7765 28.9225 40.2466C28.0743 46.1813 26.62 55.2418 26.0132 59.0088C27.1782 56.7815 29.9074 51.5757 30.3914 50.5982C36.1081 39.061 42.0657 28.7544 43.7826 26.0254C46.0594 22.382 48.062 20.9229 51.1597 20.9229C52.7685 20.923 54.6826 21.7357 55.6315 22.819C56.9178 24.2895 57.1859 26.6602 57.1411 29.244C57.0738 33.2073 56.5599 39.5264 55.8553 46.5698C55.5416 49.7057 54.9365 56.1066 54.5288 60.4004C58.1883 53.8532 64.9609 41.8109 67.6921 37.6058C70.0727 33.9402 72.466 31.5797 75.6836 31.5796C78.4595 31.5796 81.8809 33.5416 81.6772 38.7573C81.3774 46.4556 80.2673 63.2232 79.7607 70.7479C83.1662 65.7913 87.6377 58.4543 89.3148 55.6966C91.0104 52.908 92.75 50.6542 95.3898 50.5778C98.0987 50.4995 99.913 52.341 99.9959 55.1839C100.078 58.0277 98.3835 61.2256 96.1344 64.856C93.6937 68.7957 90.9621 73.0123 87.6383 76.9491C84.3148 80.8856 81.2604 83.8782 76.5991 83.8786C72.4243 83.8786 69.4869 81.1043 69.283 76.0254C69.1768 73.364 69.6804 67.6405 70.0602 63.1673C70.5 57.9875 71.0315 52.9861 71.403 49.6786C67.7337 56.3979 60.0101 70.4676 56.5348 75.9603C53.1343 81.3339 51.4774 83.2269 47.8882 83.2275C44.2977 83.2275 42.7226 80.6416 42.6717 76.7497C42.6142 72.5285 45.7852 47.1821 46.8587 38.737C45.1183 42.4616 40.839 51.6056 38.1551 57.0435C35.5587 62.3055 31.204 71.3978 28.0436 76.6357C25.7668 80.4094 23.2092 83.2273 19.4173 83.2275C15.6252 83.2275 13.4847 80.6784 13.4847 76.5788C13.4847 72.4794 14.6716 65.6492 15.9465 57.1777C16.5839 53.0781 17.3108 48.6133 18.1315 43.8761C18.7324 40.448 19.7764 34.4169 20.4183 30.7129C17.502 35.2539 12.2536 43.4278 10.6567 45.8903C8.88113 48.6291 7.28747 50.626 4.64681 50.6266C1.7329 50.6266 0.000532901 48.3522 0 45.7113C0 43.0703 1.34323 41.0344 3.52376 37.4512C6.32403 32.8465 11.3578 26.57 14.1154 23.2747C17.3656 19.3912 20.6139 16.1219 24.6257 16.1214Z";
const MUSE_STOPS = [
  [0.254808, "#0082FB"],
  [0.697115, "#0064E0"],
  [1, "#0040DC"],
] as const;

function MuseMark() {
  const id = "muse" + useId().replace(/[^A-Za-z0-9_-]/g, "");
  return (
    <svg viewBox="0 0 100 100" focusable="false">
      <defs>
        <linearGradient id={id} x1="133.245" y1="109.046" x2="24.9203" y2="-12.5565" gradientUnits="userSpaceOnUse">
          {MUSE_STOPS.map(([offset, color]) => (
            <stop key={offset} offset={offset} stopColor={color} />
          ))}
        </linearGradient>
      </defs>
      <path d={MUSE_PATH} fill={`url(#${id})`} />
    </svg>
  );
}

/** The brand at a host: the company's domain or a subdomain of it. */
export function brandAt(host: string | null | undefined): AgentBrand | null {
  const h = (host ?? "").toLowerCase();
  const on = (d: string) => h === d || h.endsWith("." + d);
  if (["claude.ai", "claude.com", "anthropic.com"].some(on)) return "claude";
  if (["chatgpt.com", "openai.com"].some(on)) return "chatgpt";
  if (["muse.ai", "agent.meta.ai"].some(on)) return "muse";
  return null;
}

/** The brand of one of your own agents, from its client ID's host; null for an opaque client ID. */
export function brandOfClient(clientId: string | null | undefined): AgentBrand | null {
  try {
    return brandAt(new URL(clientId ?? "").host);
  } catch {
    return null;
  }
}

/** The brand of a request's agent, from the server's `agent_maker`. Meta's name alone is no brand: Meta AI is Meta's too. */
export function brandOfMaker(maker: AssistantMaker | null | undefined): AgentBrand | null {
  if (maker?.kind !== "company") return null;
  const name = maker.name?.toLowerCase();
  return brandAt(maker.domain) ?? (name === "anthropic" ? "claude" : name === "openai" ? "chatgpt" : null);
}

/**
 * The brand of one of your own agents: from its `agent_maker`, which names an
 * agent that registered itself by where its sign-in goes back to (D257), else
 * from its client ID, for a server too old to send one.
 */
export function brandOfAgent(agent: { client_id?: string | null; agent_maker?: AssistantMaker | null } | null | undefined): AgentBrand | null {
  return brandOfMaker(agent?.agent_maker) ?? brandOfClient(agent?.client_id);
}

/** The agent's arch, with its maker's mark small on the corner for Claude, ChatGPT and Muse. */
export function AgentFace({ brand, color, className = "" }: { brand: AgentBrand | null; color: string; className?: string }) {
  if (!brand) return <Agent color={color} className={className} />;
  const mark = brand === "muse" ? null : MARKS[brand];
  return (
    <span className={"agent agent-mark " + brand + (className ? " " + className : "")} aria-hidden="true" data-agent-mark={brand}>
      <Agent color={color} />
      <span className="maker">
        {mark ? (
          <svg viewBox={mark.viewBox} focusable="false" dangerouslySetInnerHTML={{ __html: mark.body }} />
        ) : (
          <MuseMark />
        )}
      </span>
    </span>
  );
}
