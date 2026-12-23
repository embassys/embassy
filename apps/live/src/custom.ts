/**
 * Custom connectors on a deployed server (D208 to D213), with no account of
 * anyone's: the owner turns them on, publishes a connector file whose
 * provider is a public echo service (Postman Echo, or `LIVE_ECHO_URL`),
 * connects with an API key, and an assistant finds, reads and runs its action
 * over MCP. The echo answers with the request it got, so the run sees the key
 * arrive in the header the file names, through the platform's own egress,
 * with CEL and the schema checked on the platform itself.
 */
import { sha256 } from '@embassys/connector-manifest';
import type { Client } from '@modelcontextprotocol/client';
import { allowOwnReads, type OwnerRequest } from './harness.ts';

export const ECHO = (process.env.LIVE_ECHO_URL ?? 'https://postman-echo.com').replace(/\/+$/, '');
/** The connector's name, after its owner's username (D221): `@owner/echo`. */
export const customId = (username: string) => `@${username}/echo`;

/** The echo service as an OpenAPI document: one GET that answers with its query and headers. */
export const ECHO_DOCUMENT = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'Echo', version: '1' },
  servers: [{ url: ECHO }],
  paths: {
    '/get': {
      get: {
        operationId: 'echo',
        parameters: [
          { name: 'name', in: 'query', schema: { type: 'string' } },
          { name: 'who', in: 'query', schema: { type: 'string' } },
        ],
      },
    },
  },
});

/** The connector file, pinned to the document. */
export async function echoFile(id: string): Promise<string> {
  const pin = await sha256(new TextEncoder().encode(ECHO_DOCUMENT));
  return `
manifest: embassy.connector/1
name: '${id}'
version: 1.0.0
title: Echo
apis:
  echo: { openapi: echo.json, sha256: ${pin}, operations: [echo] }
auth:
  type: api_key
  label: Echo key
  send: { in: header, name: X-Api-Key, value: key }
  identify:
    call: echo.echo
    with: { who: "'live-account'" }
    subject: response.args.who
    label: "'Echo test account'"
tools:
  - name: echo_name
    title: Echo a name
    description: Sends a name to the echo service and returns it as the service saw it.
    effect: read
    call: echo.echo
    input:
      name: { type: string, maxLength: 64, description: The name to send }
    with: { name: input.name }
    items: '[response]'
    output:
      record:
        id: { type: string, maxLength: 64 }
        key_sent: { type: boolean }
      map:
        id: item.args.name
        key_sent: "'x-api-key' in item.headers"
    release: ['true']
`;
}

/** A tool call's structured answer, refusing an error. */
function answer(
  result: Awaited<ReturnType<Client['callTool']>>,
  tool: string,
): Record<string, unknown> {
  if (result.isError)
    throw new Error(`${tool} refused: ${JSON.stringify(result.content).slice(0, 300)}`);
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

/**
 * The whole custom connector flow on one server, as its owner (`request`, a
 * signed-in session) and their assistant (`client`); returns what it saw.
 */
export async function customConnectorFlow(request: OwnerRequest, client: Client): Promise<string> {
  const ok = async (response: Response, step: string) => {
    const text = await response.text();
    if (!response.ok) throw new Error(`${step}: ${response.status} ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };
  await ok(
    await request('/v1/admin/custom-connectors', { mode: 'on' }),
    'turning custom connectors on',
  );
  const me = await ok(await request('/v1/me'), 'reading the owner');
  const CUSTOM_ID = customId(String(me.handle));
  const CUSTOM_ACTION = `${CUSTOM_ID}.echo_name`;
  const published = await ok(
    await request('/v1/dev/connectors', {
      file: await echoFile(CUSTOM_ID),
      documents: { echo: { text: ECHO_DOCUMENT } },
    }),
    'publishing',
  );
  if (published.live !== '1.0.0') throw new Error(`published ${JSON.stringify(published)}`);
  const key = `live-${crypto.randomUUID()}`;
  const connected = await ok(
    await request('/v1/connections/key', { connector: CUSTOM_ID, key }),
    'connecting',
  );
  await allowOwnReads(request);

  const found = answer(
    await client.callTool({ name: 'find_actions', arguments: { query: 'echo name' } }),
    'find_actions',
  );
  const actions = (found.actions ?? []) as { action: string; connect_needed: boolean }[];
  const action = actions.find((a) => a.action === CUSTOM_ACTION);
  if (!action || action.connect_needed)
    throw new Error(`find_actions answered ${JSON.stringify(found)}`);
  const got = answer(
    await client.callTool({ name: 'get_action', arguments: { action: CUSTOM_ACTION } }),
    'get_action',
  );
  if (got.version !== '1.0.0') throw new Error(`get_action answered ${JSON.stringify(got)}`);
  const ran = answer(
    await client.callTool({
      name: 'run_action',
      arguments: { action: CUSTOM_ACTION, version: '1.0.0', input: { name: 'embassy-live' } },
    }),
    'run_action',
  );
  const records = ((ran.data as { records?: unknown[] } | undefined)?.records ??
    ran.records ??
    []) as {
    id: string;
    key_sent: boolean;
  }[];
  if (records[0]?.id !== 'embassy-live' || records[0]?.key_sent !== true)
    throw new Error(`run_action answered ${JSON.stringify(ran).slice(0, 400)}`);
  return `published, connected ${String(connected.label)}, found, read and ran ${CUSTOM_ACTION}: the key reached ${new URL(ECHO).host} in its header`;
}
