/**
 * Shared live-harness primitives used by `apps/live/src/run.ts`,
 * `apps/live/src/custom.ts`, `apps/live/src/servers.ts`, and verified against
 * a real in-process Embassy server with mock providers in
 * `apps/live/tests/live-harness.test.ts` on every PR.
 */
import assert from 'node:assert/strict';
import { fetchWithEdgeRetry } from '@embassys/server/testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { isTransientProviderOutage } from './own-write.ts';

export type OwnerRequest = (path: string, body?: unknown, method?: string) => Promise<Response>;

export interface ToolAndView {
  html: string;
  csp: Record<string, string[]> | undefined;
  input: Record<string, unknown>;
  result: Awaited<ReturnType<Client['callTool']>>;
}

/**
 * Allows every read tool currently at its built-in default on every account the
 * signed-in owner has connected, matching what a person does in settings now
 * that every tool asks by default (D289).
 */
export async function allowOwnReads(request: OwnerRequest): Promise<number> {
  const listed = await request('/v1/connections');
  const listedText = await listed.text();
  if (!listed.ok) {
    throw new Error(`listing connections: ${listed.status} ${listedText.slice(0, 300)}`);
  }
  const connections = JSON.parse(listedText) as {
    id: string;
    tools?: { id: string; effect: string; default: boolean }[];
  }[];
  let allowed = 0;
  for (const connection of connections) {
    for (const tool of connection.tools ?? []) {
      if (tool.effect !== 'read' || !tool.default) continue;
      const set = await request(
        `/v1/connections/${encodeURIComponent(connection.id)}/tools/${encodeURIComponent(tool.id)}`,
        { state: 'allowed' },
        'PUT',
      );
      if (!set.ok) {
        throw new Error(
          `allowing ${tool.id} on ${connection.id}: ${set.status} ${(await set.text()).slice(0, 300)}`,
        );
      }
      allowed += 1;
    }
  }
  return allowed;
}

export async function mcpClient(mcpUrl: string, accessToken: string): Promise<Client> {
  const client = new Client({ name: 'embassy-live', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      fetch: (input, init) => fetchWithEdgeRetry(input, init),
    }),
  );
  return client;
}

export async function callToolWithView(
  mcpUrl: string,
  accessToken: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<ToolAndView> {
  const client = await mcpClient(mcpUrl, accessToken);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === toolName);
    assert(tool, `${toolName} is not listed`);
    const uri = (tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri;
    assert(uri, `${toolName} names no card`);
    const view = (await client.readResource({ uri })).contents[0] as {
      text?: string;
      _meta?: { ui?: { csp?: Record<string, string[]> } };
    };
    assert(view?.text, 'the card resource is empty');
    let result = await client.callTool({ name: toolName, arguments: input });
    for (let attempt = 0; attempt < 2 && isTransientProviderOutage(result); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      result = await client.callTool({ name: toolName, arguments: input });
    }
    return { html: view.text, csp: view._meta?.ui?.csp, input, result };
  } finally {
    await client.close();
  }
}
