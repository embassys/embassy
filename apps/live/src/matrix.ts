/**
 * What the end-to-end tests must cover: every feature, on every provider
 * adapter, through every kind of client. The live runner reports one cell per
 * feature, provider and client; `docs/test-matrix.md` describes the same matrix
 * and a test keeps the two in step.
 *
 * End-to-end runs are on demand (before a release, after changing a provider
 * adapter or a connector), not on every change. A new feature, provider or
 * client is added here first, so the gap shows in the next report.
 */

export type ProviderId = 'local' | 'cloudflare' | 'vercel' | 'aws-lambda';
export type ClientId =
  | 'protocol'
  | 'claude-api'
  | 'openai-api'
  | 'claude-code'
  | 'codex-cli'
  | 'card-host'
  | 'claude-ai'
  | 'chatgpt';
export type FeatureId =
  | 'discovery'
  | 'client-registration'
  | 'owner-sign-in'
  | 'consent-and-token'
  | 'connect-google'
  | 'token-refresh'
  | 'read-calendar'
  | 'busy-times'
  | 'write-calendar'
  | 'read-email'
  | 'docs'
  | 'several-accounts'
  | 'not-connected'
  | 'access-log'
  | 'calendar-card'
  | 'invite-person'
  | 'ask-another-person'
  | 'decline'
  | 'write-for-another-person'
  | 'end-access'
  | 'outlook-calendar'
  | 'outlook-email'
  | 'outlook-write'
  | 'todoist'
  | 'federation'
  | 'custom-connector'
  | 'mock-parity';

export interface Provider {
  id: ProviderId;
  title: string;
  /** False until the adapter exists; the runner refuses it and the report marks it planned. */
  built: boolean;
  /** Assistants' MCP clients connect from their own servers, so they need a public URL. */
  public: boolean;
}

export interface Client {
  id: ClientId;
  title: string;
  /** `manual`: someone follows `docs/app-check.md`. */
  mode: 'automated' | 'manual';
}

export interface Feature {
  id: FeatureId;
  title: string;
  /** The clients that exercise this feature. */
  clients: ClientId[];
}

export const providers: Provider[] = [
  { id: 'local', title: 'Local Worker (workerd, local D1)', built: true, public: false },
  { id: 'cloudflare', title: 'Cloudflare Workers + D1', built: true, public: true },
  { id: 'vercel', title: 'Vercel + Postgres', built: false, public: true },
  { id: 'aws-lambda', title: 'AWS Lambda + Postgres', built: false, public: true },
];

export const clients: Client[] = [
  { id: 'protocol', title: 'MCP protocol client (OAuth, DCR, PKCE)', mode: 'automated' },
  { id: 'claude-api', title: 'Claude API (MCP connector)', mode: 'automated' },
  { id: 'openai-api', title: 'OpenAI Responses API (MCP tool)', mode: 'automated' },
  { id: 'claude-code', title: 'Claude Code CLI (print mode)', mode: 'automated' },
  { id: 'codex-cli', title: 'OpenAI Codex CLI (exec mode)', mode: 'automated' },
  { id: 'card-host', title: 'MCP Apps host bridge in Chromium', mode: 'automated' },
  { id: 'claude-ai', title: 'claude.ai and Claude Desktop', mode: 'manual' },
  { id: 'chatgpt', title: 'ChatGPT', mode: 'manual' },
];

const apps: ClientId[] = ['claude-ai', 'chatgpt'];
/** Real models through a real MCP client, scored on the cases in `cases.ts`. */
export const agentClients: ClientId[] = ['claude-api', 'openai-api', 'claude-code', 'codex-cli'];

export const features: Feature[] = [
  {
    id: 'discovery',
    title: 'Protected-resource and authorization-server metadata',
    clients: ['protocol', ...apps],
  },
  {
    id: 'client-registration',
    title: 'Assistant registers itself (DCR, CIMD)',
    clients: ['protocol', ...apps],
  },
  {
    id: 'owner-sign-in',
    title: 'Owner signs in; only invited accounts exist',
    clients: ['protocol', ...apps],
  },
  {
    id: 'consent-and-token',
    title: 'Consent page and PKCE token exchange',
    clients: ['protocol', ...apps],
  },
  {
    id: 'connect-google',
    title: "Owner connects Google on the server's home page",
    clients: [...apps],
  },
  {
    id: 'token-refresh',
    title: 'Expired Google access token is refreshed',
    clients: ['protocol'],
  },
  {
    id: 'read-calendar',
    title: 'read_calendar answers from the real calendar',
    clients: ['protocol', ...agentClients, ...apps],
  },
  {
    id: 'busy-times',
    title: 'read_calendar with show_titles false returns busy times only',
    clients: ['protocol', ...apps],
  },
  {
    id: 'write-calendar',
    title: 'write_calendar adds an event to the real calendar',
    clients: ['protocol', ...apps],
  },
  {
    id: 'read-email',
    title: 'read_email searches the real mailbox and labels the result untrusted',
    clients: ['protocol', 'card-host', ...apps],
  },
  {
    id: 'docs',
    title: 'write_doc creates and appends to a real document; read_doc finds and opens it',
    clients: ['protocol', ...apps],
  },
  {
    id: 'several-accounts',
    title: 'Reads cover every connected Google account and name each; writes must pick one',
    clients: ['protocol', ...apps],
  },
  {
    id: 'not-connected',
    title: 'Waits for the owner, with approve and connect links, when Google is not connected',
    clients: ['protocol', ...agentClients, 'card-host', ...apps],
  },
  {
    id: 'access-log',
    title: 'Each call is recorded in the access log',
    clients: ['protocol'],
  },
  {
    id: 'calendar-card',
    title: 'Calendar card renders the real result (light and dark)',
    clients: ['card-host', ...apps],
  },
  {
    id: 'invite-person',
    title: 'The admin invites a second person, who joins and lets in their own assistant',
    clients: ['protocol', ...apps],
  },
  {
    id: 'ask-another-person',
    title:
      "An assistant asks for another person's calendar, waits, and reads it once they approve; parts they leave out stay out",
    clients: ['protocol', ...apps],
  },
  {
    id: 'decline',
    title: 'The owner declines; following the request answers declined',
    clients: ['protocol', ...apps],
  },
  {
    id: 'write-for-another-person',
    title: "An assistant adds an event to another person's calendar once they approve it",
    clients: ['protocol', ...apps],
  },
  {
    id: 'end-access',
    title: 'The owner ends a permission; the next read is refused',
    clients: ['protocol', ...apps],
  },
  {
    id: 'outlook-calendar',
    title:
      'read_calendar reads Outlook: an expired token refreshed, a seeded event, busy times without titles',
    clients: ['protocol', ...apps],
  },
  {
    id: 'outlook-email',
    title: 'read_email finds an Outlook message; its body and attachment open',
    clients: ['protocol', 'card-host', ...apps],
  },
  {
    id: 'outlook-write',
    title: 'write_calendar and send_email on the Outlook account',
    clients: ['protocol', ...apps],
  },
  {
    id: 'todoist',
    title: 'read_tasks reads Todoist with locked refresh-token persistence',
    clients: ['protocol', 'card-host', ...apps],
  },
  {
    id: 'federation',
    title: 'Two throwaway servers register with Central and complete a cross-server read',
    clients: ['protocol', ...apps],
  },
  {
    id: 'custom-connector',
    title:
      'A connector file is published, connected with an API key and its action found, read and run over MCP (D208)',
    clients: ['protocol', ...agentClients, ...apps],
  },
  {
    id: 'mock-parity',
    title: 'Local provider mock servers match the real providers wire shapes and status codes',
    clients: ['protocol'],
  },
];

export type CellStatus = 'pass' | 'fail' | 'skip' | 'manual' | 'planned';

export interface Cell {
  provider: ProviderId;
  feature: FeatureId;
  client: ClientId;
  status: CellStatus;
  detail: string;
}

/** Every cell the matrix asks for, before anything ran. */
export function plannedCells(): Cell[] {
  const cells: Cell[] = [];
  for (const provider of providers) {
    for (const feature of features) {
      for (const clientId of feature.clients) {
        const client = clients.find((c) => c.id === clientId)!;
        const appsCannotReach = client.mode === 'manual' && !provider.public;
        const status: CellStatus = !provider.built
          ? 'planned'
          : appsCannotReach
            ? 'skip'
            : client.mode === 'manual'
              ? 'manual'
              : 'skip';
        const detail = !provider.built
          ? 'adapter not built yet'
          : appsCannotReach
            ? 'the apps cannot reach a local server'
            : client.mode === 'manual'
              ? 'docs/app-check.md'
              : 'not run';
        cells.push({
          provider: provider.id,
          feature: feature.id,
          client: clientId,
          status,
          detail,
        });
      }
    }
  }
  return cells;
}
