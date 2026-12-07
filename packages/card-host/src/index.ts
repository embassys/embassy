/**
 * Renders MCP App cards in Chromium the way an MCP Apps host does, so tests can
 * check that a card draws a real tool result inside a sandbox with the CSP its
 * resource declares.
 *
 * The page set-up follows the reference host in modelcontextprotocol/ext-apps
 * (`examples/basic-host`): the host page and the sandbox proxy live on two
 * origins, the proxy's CSP comes from the resource's `_meta.ui.csp`, and the
 * host talks to the card through the official `AppBridge`. Both origins are
 * served by request interception, so no ports are opened.
 */
import { fileURLToPath } from 'node:url';
import type { McpUiResourceCsp } from '@modelcontextprotocol/ext-apps/app-bridge';
import { chromium, type Browser, type Frame } from 'playwright-core';
import { build } from 'vite-plus';
import type { HostRenderInput, HostRenderOutput } from './host.ts';

const HOST_ORIGIN = 'http://host.card-host.test';
const SANDBOX_ORIGIN = 'http://sandbox.card-host.test';

/**
 * Simulated MCP Apps host container profiles matching real consumer hosts:
 * - `claude-inline`: narrow chat-column inline container (420px)
 * - `chatgpt-inline`: wider chat-column inline container (680px)
 */
export const HOST_PROFILES = {
  'claude-inline': { width: 420 },
  'chatgpt-inline': { width: 680 },
} as const;

export type HostProfileName = keyof typeof HOST_PROFILES;

export interface CardLayoutMetrics {
  clientWidth: number;
  scrollWidth: number;
  clientHeight: number;
  scrollHeight: number;
  reportedHeight: number;
  /** True when the rendered card overflows horizontally beyond its host container. */
  horizontalOverflow: boolean;
  /** True when content overflows vertically beyond the reported iframe height (causing inner scrollbars). */
  verticalOverflow: boolean;
}

export interface RenderInput {
  /** The card resource's HTML (`text/html;profile=mcp-app`). */
  html: string;
  /** `_meta.ui.csp` from the resource. */
  csp?: McpUiResourceCsp | undefined;
  toolInput?: Record<string, unknown>;
  /** The `CallToolResult` the host received. */
  toolResult: HostRenderInput['toolResult'];
  theme?: 'light' | 'dark';
  /** Named host viewport profile; overridden if `width` is also given. */
  profile?: HostProfileName;
  width?: number;
  /** Answers the card's own tool calls (`tools/call`), as a host forwards them to the server. */
  callTool?: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<HostRenderInput['toolResult']>;
  /** Waits until the card shows this text, for a card that follows a request. */
  waitForText?: string;
  /** The time the card's clock shows, for results whose deadlines a test's own clock set. */
  now?: Date;
  /** Elements to click in the card once it has drawn, in order, by CSS selector. */
  click?: string[];
}

export interface RenderedCard {
  /** The card's visible text after it drew the result. */
  text: string;
  /** Heights the card reported; the last is its final height. */
  heights: number[];
  sizedAfterResult: boolean;
  /** Console errors from any frame, including CSP violations. */
  errors: string[];
  /** SecurityPolicyViolation events captured inside the card frame. */
  cspViolations: string[];
  /** Measured layout and overflow geometry inside the card iframe after settling. */
  layout: CardLayoutMetrics;
  /** A PNG of the card as the host shows it. */
  screenshot: Buffer;
  /** The card's markup after it drew the result and any clicks, without its scripts and styles. */
  html: string;
  /** The links the card asked the host to open (`ui/open-link`), in order. */
  openedLinks: string[];
  /** Whether a click navigated the card's own frame or opened a window itself, which a link must never do. */
  navigated: boolean;
}

/**
 * Asserts that a rendered card initialized cleanly without console errors, CSP
 * violations, unintended frame navigation, horizontal overflow, or clipped inner scrollbars.
 */
export function assertHealthyCard(card: RenderedCard, label = 'card'): void {
  if (card.errors.length > 0) {
    throw new Error(`${label}: console errors: ${card.errors.join('; ')}`);
  }
  if (card.cspViolations.length > 0) {
    throw new Error(`${label}: CSP violations: ${card.cspViolations.join('; ')}`);
  }
  if (!card.sizedAfterResult) {
    throw new Error(`${label}: did not report its size after the result`);
  }
  if (card.layout.reportedHeight <= 0) {
    throw new Error(`${label}: reported non-positive height (${card.layout.reportedHeight}px)`);
  }
  if (card.layout.horizontalOverflow) {
    throw new Error(
      `${label}: horizontal overflow (scrollWidth=${card.layout.scrollWidth}px > clientWidth=${card.layout.clientWidth}px)`,
    );
  }
  if (card.layout.verticalOverflow) {
    throw new Error(
      `${label}: vertical overflow / inner scrollbar (scrollHeight=${card.layout.scrollHeight}px > clientHeight=${card.layout.clientHeight}px, reported=${card.layout.reportedHeight}px)`,
    );
  }
  if (card.navigated) {
    throw new Error(`${label}: card unexpectedly navigated its own frame or opened a popup`);
  }
}

export interface CardHost {
  render(input: RenderInput): Promise<RenderedCard>;
  close(): Promise<void>;
}

export interface CardHostOptions {
  /** A Chromium binary to use instead of Playwright's; also read from `CHROMIUM_PATH`. */
  executablePath?: string | undefined;
  timeoutMs?: number;
}

/** Bundles `host.ts` with its dependencies into one script for the page. */
async function hostScript(): Promise<string> {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL('./host.ts', import.meta.url)),
        formats: ['iife'],
        name: 'cardHost',
      },
    },
  });
  const results = Array.isArray(output) ? output : [output];
  for (const result of results) {
    if ('output' in result) {
      const chunk = result.output.find((item) => item.type === 'chunk');
      if (chunk && 'code' in chunk) return chunk.code;
    }
  }
  throw new Error('could not bundle the card host script');
}

/** The sandbox proxy, after basic-host's `sandbox.ts`: relays messages and writes the card. */
const SANDBOX_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<style>html,body{margin:0;height:100vh;width:100vw;background:transparent}
body{display:flex;flex-direction:column}iframe{border:0;flex-grow:1;background:transparent;color-scheme:inherit}</style>
</head><body><script>
(() => {
  const HOST = ${JSON.stringify(HOST_ORIGIN)};
  const OWN = window.location.origin;
  const inner = document.createElement('iframe');
  inner.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  document.body.appendChild(inner);
  window.addEventListener('message', (event) => {
    if (event.source === window.parent) {
      if (event.origin !== HOST) return;
      if (event.data && event.data.method === 'ui/notifications/sandbox-resource-ready') {
        const { html, sandbox } = event.data.params;
        if (typeof sandbox === 'string') inner.setAttribute('sandbox', sandbox);
        const doc = inner.contentDocument;
        doc.open(); doc.write(html); doc.close();
        inner.contentWindow.addEventListener('securitypolicyviolation', (e) => {
          window.parent.postMessage({
            jsonrpc: '2.0',
            method: 'card-host/csp-violation',
            params: { directive: e.violatedDirective, blocked: e.blockedURI },
          }, HOST);
        });
      } else if (inner.contentWindow) {
        inner.contentWindow.postMessage(event.data, '*');
      }
    } else if (event.source === inner.contentWindow) {
      if (event.origin !== OWN) return;
      window.parent.postMessage(event.data, HOST);
    }
  });
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} }, HOST);
})();
</script></body></html>`;

function domains(list: string[] | undefined): string {
  return (list ?? []).filter((d) => typeof d === 'string' && !/[;\r\n'" ]/.test(d)).join(' ');
}

/** The proxy's Content-Security-Policy header, as basic-host's `serve.ts` builds it. */
export function sandboxCsp(csp: McpUiResourceCsp | undefined): string {
  const resources = domains(csp?.resourceDomains);
  const connect = domains(csp?.connectDomains);
  const frames = domains(csp?.frameDomains);
  return [
    "default-src 'self' 'unsafe-inline'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${resources}`.trim(),
    `style-src 'self' 'unsafe-inline' blob: data: ${resources}`.trim(),
    `img-src 'self' data: blob: ${resources}`.trim(),
    `font-src 'self' data: blob: ${resources}`.trim(),
    `media-src 'self' data: blob: ${resources}`.trim(),
    `connect-src 'self' ${connect}`.trim(),
    `worker-src 'self' blob: ${resources}`.trim(),
    frames ? `frame-src ${frames}` : "frame-src 'none'",
    "object-src 'none'",
  ].join('; ');
}

async function cardFrame(frames: Frame[]): Promise<Frame> {
  // The card is the frame inside the sandbox proxy.
  const proxy = frames.find((frame) => frame.url().startsWith(SANDBOX_ORIGIN));
  const card = proxy?.childFrames()[0];
  if (!card) throw new Error('the card frame was not created');
  return card;
}

export async function openCardHost(options: CardHostOptions = {}): Promise<CardHost> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const script = await hostScript();
  const executablePath = options.executablePath ?? process.env.CHROMIUM_PATH;
  const browser: Browser = await chromium.launch(executablePath ? { executablePath } : {});

  return {
    async render(input) {
      const theme = input.theme ?? 'light';
      const width = input.width ?? (input.profile ? HOST_PROFILES[input.profile].width : 640);
      const context = await browser.newContext({
        colorScheme: theme,
        viewport: { width: width + 40, height: 900 },
      });
      try {
        if (input.now) await context.clock.setFixedTime(input.now);
        const page = await context.newPage();
        const errors: string[] = [];
        const cspViolations: string[] = [];
        page.on('console', (message) => {
          if (message.type() === 'error') errors.push(message.text());
        });
        page.on('pageerror', (error) => errors.push(error.message));
        await page.exposeFunction(
          'cardHostReportCspViolation',
          (directive: string, blocked: string) => {
            cspViolations.push(`${directive}${blocked ? ` (${blocked})` : ''}`);
          },
        );
        await page.route(`${HOST_ORIGIN}/**`, (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><head><meta charset="utf-8"></head><body><script>window.addEventListener('message',(e)=>{if(e.data&&e.data.method==='card-host/csp-violation'&&window.cardHostReportCspViolation){window.cardHostReportCspViolation(e.data.params.directive||'',e.data.params.blocked||'');}});${script}</script></body></html>`,
          }),
        );
        await page.route(`${SANDBOX_ORIGIN}/**`, (route) => {
          const csp = new URL(route.request().url()).searchParams.get('csp');
          return route.fulfill({
            contentType: 'text/html',
            headers: { 'content-security-policy': sandboxCsp(csp ? JSON.parse(csp) : undefined) },
            body: SANDBOX_HTML,
          });
        });
        // Anything else the card tries to load is outside its declared CSP or not ours.
        await page.route(
          (url) => !url.href.startsWith(HOST_ORIGIN) && !url.href.startsWith(SANDBOX_ORIGIN),
          (route) => route.abort(),
        );

        if (input.callTool) await page.exposeFunction('cardHostCallTool', input.callTool);
        await page.goto(`${HOST_ORIGIN}/`);
        const hostInput: HostRenderInput = {
          html: input.html,
          csp: input.csp,
          toolInput: input.toolInput ?? {},
          toolResult: input.toolResult,
          theme,
          width,
          sandboxUrl: `${SANDBOX_ORIGIN}/sandbox.html`,
          timeoutMs,
          serverTools: !!input.callTool,
        };
        const result = await page.evaluate(
          (value) =>
            (
              globalThis as unknown as {
                renderCard(input: HostRenderInput): Promise<HostRenderOutput>;
              }
            ).renderCard(value),
          hostInput,
        );
        const card = await cardFrame(page.frames());
        if (input.waitForText) {
          await card.waitForFunction(
            (t) => document.body.innerText.includes(t),
            input.waitForText,
            {
              timeout: timeoutMs,
            },
          );
        }
        const frameUrl = card.url();
        let popups = 0;
        context.on('page', () => popups++);
        const openedCount = () =>
          page.evaluate(
            () =>
              ((globalThis as { cardHostOpenedLinks?: string[] }).cardHostOpenedLinks ?? []).length,
          );
        for (const selector of input.click ?? []) {
          const before = await openedCount();
          await card.click(selector);
          // A link is opened over postMessage; give the host a moment to hear it.
          const until = Date.now() + 1_000;
          while ((await openedCount()) === before && Date.now() < until)
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const settledHeights = await page.evaluate(() =>
          (
            globalThis as unknown as { cardHostWaitSettle?: () => Promise<number[]> }
          ).cardHostWaitSettle?.(),
        );
        const heights = settledHeights?.length ? settledHeights : result.heights;
        const text = await card.evaluate(() => document.body.innerText);
        const html = await card.evaluate(() => {
          const body = document.body.cloneNode(true) as HTMLElement;
          body.querySelectorAll('script, style').forEach((node) => node.remove());
          return body.innerHTML;
        });
        const geometry = await card.evaluate(() => {
          const doc = document.documentElement;
          const body = document.body;
          return {
            clientWidth: doc.clientWidth,
            scrollWidth: Math.max(doc.scrollWidth, body.scrollWidth),
            clientHeight: doc.clientHeight,
            scrollHeight: Math.max(doc.scrollHeight, body.scrollHeight),
          };
        });
        const reportedHeight = heights.at(-1) ?? 0;
        const layout: CardLayoutMetrics = {
          ...geometry,
          reportedHeight,
          horizontalOverflow: geometry.scrollWidth > geometry.clientWidth + 1,
          verticalOverflow: geometry.scrollHeight > geometry.clientHeight + 2,
        };
        const openedLinks = await page.evaluate(() => [
          ...((globalThis as { cardHostOpenedLinks?: string[] }).cardHostOpenedLinks ?? []),
        ]);
        const screenshot = await page.locator('#card').screenshot();
        return {
          text,
          ...result,
          heights,
          errors,
          cspViolations,
          layout,
          screenshot,
          html,
          openedLinks,
          navigated: popups > 0 || card.isDetached() || card.url() !== frameUrl,
        };
      } finally {
        await context.close();
      }
    },
    close: () => browser.close(),
  };
}
