/**
 * The host page's script, bundled for the browser by `index.ts`. It does what an
 * MCP Apps host does with a tool result: loads the card into a sandbox proxy on
 * another origin, connects the official `AppBridge`, sends the HTML, waits for
 * the card to initialize, then sends the tool input and result.
 */
import {
  AppBridge,
  PostMessageTransport,
  type McpUiResourceCsp,
} from '@modelcontextprotocol/ext-apps/app-bridge';

/** The test's tool handler, exposed to the page by `index.ts` when it gives one. */
type CallTool = (params: unknown) => Promise<Parameters<AppBridge['sendToolResult']>[0]>;

export interface HostRenderInput {
  html: string;
  csp: McpUiResourceCsp | undefined;
  toolInput: Record<string, unknown>;
  toolResult: Parameters<AppBridge['sendToolResult']>[0];
  theme: 'light' | 'dark';
  width: number;
  sandboxUrl: string;
  timeoutMs: number;
  /** The card may call the server's tools, answered by the test's handler. */
  serverTools: boolean;
}

export interface HostRenderOutput {
  /** Heights the card reported, in order; the last one is after the result. */
  heights: number[];
  /** The card reported its size after receiving the result. */
  sizedAfterResult: boolean;
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms),
    ),
  ]);
}

async function renderCard(input: HostRenderInput): Promise<HostRenderOutput> {
  document.documentElement.style.colorScheme = input.theme;
  document.body.style.margin = '0';
  document.body.style.background = input.theme === 'dark' ? '#262624' : '#ffffff';

  const iframe = document.createElement('iframe');
  iframe.id = 'card';
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  iframe.style.cssText = `display:block;border:0;width:${input.width}px;height:80px;`;

  const proxyReady = new Promise<void>((resolve) => {
    const listener = (event: MessageEvent) => {
      if (
        event.source === iframe.contentWindow &&
        event.data?.method === 'ui/notifications/sandbox-proxy-ready'
      ) {
        window.removeEventListener('message', listener);
        resolve();
      }
    };
    window.addEventListener('message', listener);
  });
  const sandbox = new URL(input.sandboxUrl);
  sandbox.searchParams.set('csp', JSON.stringify(input.csp ?? {}));
  iframe.src = sandbox.href;
  document.body.append(iframe);
  await within(proxyReady, input.timeoutMs, 'the sandbox proxy');

  const bridge = new AppBridge(
    null,
    { name: 'Embassy card host', version: '1.0.0' },
    { openLinks: {}, ...(input.serverTools ? { serverTools: {} } : {}) },
    {
      hostContext: {
        theme: input.theme,
        platform: 'web',
        displayMode: 'inline',
        availableDisplayModes: ['inline'],
        containerDimensions: { maxHeight: 4000, width: input.width },
      },
    },
  );

  // A link the card asks the host to open is recorded, as a host would open it in a new tab.
  const opened: string[] = [];
  (globalThis as { cardHostOpenedLinks?: string[] }).cardHostOpenedLinks = opened;
  bridge.onopenlink = async ({ url }) => {
    opened.push(url);
    return {};
  };

  if (input.serverTools) {
    const call = (globalThis as unknown as { cardHostCallTool: CallTool }).cardHostCallTool;
    bridge.oncalltool = (params) =>
      call(params) as ReturnType<NonNullable<AppBridge['oncalltool']>>;
  }

  const heights: number[] = [];
  let resultSent = false;
  let sizedAfterResult = false;
  let onSizedAfterResult: () => void = () => {};
  const sizedAfter = new Promise<void>((resolve) => (onSizedAfterResult = resolve));
  let lastSize = performance.now();
  bridge.onsizechange = ({ height }) => {
    if (height === undefined) return;
    heights.push(height);
    lastSize = performance.now();
    iframe.style.height = `${height}px`;
    if (resultSent) {
      sizedAfterResult = true;
      onSizedAfterResult();
    }
  };
  const initialized = new Promise<void>((resolve) => (bridge.oninitialized = () => resolve()));

  const frame = iframe.contentWindow;
  if (!frame) throw new Error('the sandbox iframe has no window');
  await bridge.connect(new PostMessageTransport(frame, frame));
  await bridge.sendSandboxResourceReady({ html: input.html, csp: input.csp });
  await within(initialized, input.timeoutMs, 'the card to initialize');

  await bridge.sendToolInput({ arguments: input.toolInput });
  resultSent = true;
  await bridge.sendToolResult(input.toolResult);
  await within(sizedAfter, input.timeoutMs, 'the card to report its size after the result').catch(
    () => {},
  );
  // A card may draw in steps; its size has settled once it stops changing.
  const waitSettle = async (maxMs = input.timeoutMs): Promise<number[]> => {
    // Allow one animation frame for ResizeObserver callbacks after DOM mutations.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const settledBy = performance.now() + maxMs;
    while (performance.now() - lastSize < 300 && performance.now() < settledBy) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return [...heights];
  };
  (globalThis as { cardHostWaitSettle?: () => Promise<number[]> }).cardHostWaitSettle = () =>
    waitSettle();
  await waitSettle();
  return { heights, sizedAfterResult };
}

(globalThis as { renderCard?: typeof renderCard }).renderCard = renderCard;
